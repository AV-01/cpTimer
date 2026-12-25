import AVFoundation
import CoreVideo
import Foundation
import JavaScriptCore

struct SolveReport: Codable, Sendable {
    struct Move: Codable, Sendable {
        let move: String
        let startMs: Double
        let endMs: Double
    }
    struct Phase: Codable, Sendable {
        let label: String
        let caseName: String?
        let durationMs: Double
        let moveCount: Int
        let algorithm: String
    }
    struct Tip: Codable, Sendable {
        let title: String
        let detail: String
    }
    let moves: [Move]
    let phases: [Phase]
    let tips: [Tip]
    let totalMs: Double
    let postStopMs: Double
    let backend: String
    let observations: Int
    let replayedVideo: Bool
    let penalty: String?
}

enum ReconstructionProgress: Equatable, Sendable {
    case savingVideo
    case checkingCapture
    case searchingLive
    case findingFrames
    case readingVideo(fraction: Double, frames: Int)
    case searchingReplay
    case thoroughSearch
    case savingResult
}

/// A measure of media consumed, not a prediction of time left to reconstruct.
struct VideoScanProgress {
    let startMs: Double
    let endMs: Double

    func fraction(at timestampMs: Double) -> Double {
        guard startMs.isFinite, endMs.isFinite, timestampMs.isFinite, endMs > startMs else { return 0 }
        return min(1, max(0, (timestampMs - startMs) / (endMs - startMs)))
    }
}

private struct CoreReport: Decodable {
    let moves: [SolveReport.Move]
    let phases: [SolveReport.Phase]
    let tips: [SolveReport.Tip]
    let totalMs: Double
    let penalty: String?
}

private enum PipelineError: LocalizedError {
    case resources
    case javascript(String)
    case video(String)
    case unsolved

    var errorDescription: String? {
        switch self {
        case .resources: "Cube-Vision needs its bundled core and both models. Install the complete IPA."
        case let .javascript(message): message
        case let .video(message): message
        case .unsolved: "The recorded moves could not be verified against the scramble. The video was kept; use good lighting and keep the cube in view."
        }
    }
}

// A single queue owns JavaScriptCore, inference sessions and fit state. Capture
// never waits for it or holds more than one app-owned camera frame for analysis.
final class CubePipeline: @unchecked Sendable {
    private let queue = DispatchQueue(label: "app.cptimer.cubevision.vision", qos: .userInitiated)
    private let gate = NSLock()
    private var accepting = false
    private var busy = false
    private var nextMs: Double?
    private var lastCameraStamp: (mediaMs: Double, host: Double)?
    private var runtime: Runtime?
    private var coreHost: (context: JSContext, core: JSValue)?
    private var frame = 0
    private var liveError: Error?

    private struct Runtime {
        let context: JSContext
        let core: JSValue
        let vision: DeviceVision

        func call(_ method: String, _ arguments: [Any] = []) throws -> JSValue {
            context.exception = nil
            let result = core.invokeMethod(method, withArguments: arguments)
            if let error = context.exception {
                throw PipelineError.javascript(error.toString() ?? "The reconstruction core reported an error.")
            }
            guard let result else { throw PipelineError.javascript("Missing CubeCore.\(method).") }
            return result
        }
    }

    @discardableResult
    func prepare() async throws -> String { try await work { try self.load().vision.backend } }

    func newScramble() async throws -> String {
        try await work {
            // The scramble is available before model loading/warmup completes.
            let (_, core) = try self.loadCore()
            guard let scramble = core.invokeMethod("scramble", withArguments: [])?.toString(), !scramble.isEmpty else {
                throw PipelineError.javascript("Could not generate a scramble.")
            }
            return scramble
        }
    }

    func begin() async throws {
        try await work {
            _ = try self.load().call("reset")
            self.frame = 0
            self.liveError = nil
            self.gate.withLock {
                self.nextMs = nil
                self.lastCameraStamp = nil
                self.accepting = true
            }
        }
    }

    func offer(_ image: CVPixelBuffer, at tMs: Double) {
        guard tMs.isFinite else { return }
        gate.lock()
        defer { gate.unlock() }
        guard accepting else { return }
        lastCameraStamp = (tMs, ProcessInfo.processInfo.systemUptime)
        guard !busy, nextMs.map({ tMs + 2 >= $0 }) ?? true else { return }
        nextMs = max((nextMs ?? tMs) + 100, tMs)
        busy = true
        queue.async {
            defer { self.gate.withLock { self.busy = false } }
            guard self.liveError == nil, let runtime = self.runtime else { return }
            do { try self.observe(image, tMs, runtime: runtime) }
            catch { self.liveError = error }
        }
    }

    func finish(scramble: String, stopMs: Double, video: URL, videoStartMs: Double, top: String, front: String,
                progress: @escaping @Sendable (ReconstructionProgress) -> Void) async throws -> SolveReport {
        progress(.checkingCapture)
        let stopHost = gate.withLock {
            accepting = false
            return lastCameraStamp.map { $0.host - ($0.mediaMs - stopMs) / 1_000 }
                ?? ProcessInfo.processInfo.systemUptime
        }
        let arguments: [Any] = [scramble, stopMs, top, front]
        if let report = try await work({ () throws -> SolveReport? in
            let runtime = try self.load()
            guard self.liveError == nil, try runtime.call("liveCoverage", [stopMs]).toBool() else { return nil }
            progress(.searchingLive)
            return try self.solve(runtime, arguments, standard: false, replay: false, stopHost: stopHost)
        }) { return report }

        progress(.findingFrames)
        let asset = AVURLAsset(url: video)
        guard let track = try await asset.loadTracks(withMediaType: .video).first else {
            throw PipelineError.video("No video track was recorded.")
        }
        let cutoff = stopMs + 1_000
        let timeRange = try? await track.load(.timeRange)
        let durationMs = timeRange?.duration.seconds ?? 0
        let endMs = durationMs.isFinite && durationMs > 0 ? videoStartMs + durationMs * 1_000 : cutoff
        return try await work {
            let runtime = try self.load()
            try self.observeRecording(asset, track, range: .init(startMs: videoStartMs, endMs: min(endMs, cutoff)),
                cutoff: cutoff, runtime: runtime, progress: progress)
            progress(.searchingReplay)
            if let report = try self.solve(runtime, arguments, standard: false, replay: true, stopHost: stopHost) {
                return report
            }
            progress(.thoroughSearch)
            guard let report = try self.solve(runtime, arguments, standard: true, replay: true, stopHost: stopHost) else {
                throw PipelineError.unsolved
            }
            return report
        }
    }

    private func solve(_ runtime: Runtime, _ arguments: [Any], standard: Bool, replay: Bool, stopHost: Double) throws -> SolveReport? {
        let text = try runtime.call("solve", arguments + [standard]).toString() ?? "null"
        guard let result = try JSONDecoder().decode(CoreReport?.self, from: Data(text.utf8)) else { return nil }
        return SolveReport(moves: result.moves, phases: result.phases, tips: result.tips,
            totalMs: result.totalMs, postStopMs: max(0, ProcessInfo.processInfo.systemUptime - stopHost) * 1_000,
            backend: runtime.vision.backend, observations: Int(try runtime.call("count").toInt32()),
            replayedVideo: replay, penalty: result.penalty)
    }

    private func observeRecording(_ asset: AVAsset, _ track: AVAssetTrack, range: VideoScanProgress, cutoff: Double,
                                  runtime: Runtime, progress: (ReconstructionProgress) -> Void) throws {
        _ = try runtime.call("reset")
        frame = 0
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw PipelineError.video("The recording cannot be decoded on this phone.") }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? PipelineError.video("Could not read the recording.") }
        defer { if reader.status == .reading { reader.cancelReading() } }
        var first: Double?
        var previous = -Double.infinity
        var lastSampleMs: Double?
        var lastUpdate = ProcessInfo.processInfo.systemUptime
        progress(.readingVideo(fraction: 0, frames: 0))
        while try autoreleasepool(invoking: {
            guard let sample = output.copyNextSampleBuffer() else { return false }
            let pts = CMSampleBufferGetPresentationTimeStamp(sample).seconds
            guard pts.isFinite, let pixels = CMSampleBufferGetImageBuffer(sample) else { return true }
            if first == nil { first = pts }
            let tMs = (pts - (first ?? pts)) * 1_000 + range.startMs
            if tMs > cutoff { return false }
            // Repair pass samples at the tracker's 20 Hz design rate, not every
            // camera PTS: live analysis used the same cadence.
            guard tMs > previous else { return true }
            if let last = lastSampleMs, tMs - last < 100 { return true }
            lastSampleMs = tMs
            try observe(pixels, tMs, runtime: runtime)
            previous = tMs
            let now = ProcessInfo.processInfo.systemUptime
            if now - lastUpdate >= 0.25 {
                progress(.readingVideo(fraction: range.fraction(at: tMs), frames: frame))
                lastUpdate = now
            }
            return true
        }) {}
        if let error = reader.error { throw error }
        if frame == 0 { throw PipelineError.video("The recording contained no readable frames.") }
    }

    private func observe(_ pixels: CVPixelBuffer, _ tMs: Double, runtime: Runtime) throws {
        defer { frame += 1 }
        try autoreleasepool { try runtime.vision.observe(pixels, frame: frame, tMs: tMs) }
    }

    private func loadCore() throws -> (JSContext, JSValue) {
        if let coreHost { return coreHost }
        guard let script = Bundle.main.url(forResource: "CubeCore", withExtension: "js"), let context = JSContext() else {
            throw PipelineError.resources
        }
        context.evaluateScript(try String(contentsOf: script, encoding: .utf8), withSourceURL: script)
        if let error = context.exception {
            throw PipelineError.javascript(error.toString() ?? "Could not initialize the reconstruction core.")
        }
        guard let core = context.objectForKeyedSubscript("CubeCore"), core.isObject else { throw PipelineError.resources }
        coreHost = (context, core)
        return (context, core)
    }

    private func load() throws -> Runtime {
        if let runtime { return runtime }
        guard let resources = Bundle.main.resourceURL else { throw PipelineError.resources }
        let (context, core) = try loadCore()
        let vision = try DeviceVision(context: context, models: resources.appendingPathComponent("Models", isDirectory: true))
        let runtime = Runtime(context: context, core: core, vision: vision)
        self.runtime = runtime
        return runtime
    }

    private func work<T>(_ action: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try autoreleasepool(invoking: action) }) }
        }
    }
}
