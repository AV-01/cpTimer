import AVFoundation
import CoreVideo
import Foundation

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
    let states: [String]?
    let phases: [Phase]
    let tips: [Tip]
    let totalMs: Double
    let postStopMs: Double
    let backend: String
    let observations: Int
    let replayedVideo: Bool
    let penalty: String?
}

struct PipelineDiagnostics: Codable, Sendable {
    struct Stage: Codable, Sendable {
        let name: String
        let elapsedMs: Double
        let frames: Int
    }
    var backend = ""
    var backendDetails = ""
    var error: String?
    var liveError: String?
    var stopMs = 0.0
    var videoStartMs = 0.0
    var videoEndMs: Double?
    var offeredFrames = 0
    var busyDrops = 0
    var cadenceSkips = 0
    var liveFrames = 0
    var stages: [Stage] = []
    var observations: [String] = []
    var observationData: String?
    var osVersion = ProcessInfo.processInfo.operatingSystemVersionString
    var thermalAtStart = ProcessInfo.processInfo.thermalState.rawValue
    var thermalAtReport = ProcessInfo.processInfo.thermalState.rawValue
    var lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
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
    let states: [String]?
    let phases: [SolveReport.Phase]
    let tips: [SolveReport.Tip]
    let totalMs: Double
    let penalty: String?
}

private enum PipelineError: LocalizedError {
    case resources
    case javascript(String)
    case video(String)
    case unsolved(String)

    var errorDescription: String? {
        switch self {
        case .resources: "Cube-Vision needs its bundled core and model. Install the complete IPA."
        case let .javascript(message): message
        case let .video(message): message
        case let .unsolved(reason): "The recorded moves could not be verified against the scramble. \(reason) The original clip and local diagnostic report are available below; no solve was guessed."
        }
    }
}

// Synchronous enqueueing makes capture, finish and cancellation barriers ordered
// even though the operations themselves suspend for the worker.
private final class SerialTasks: @unchecked Sendable {
    private let lock = NSLock()
    private var tail: Task<Void, Never>?

    func enqueue<T>(_ operation: @escaping () async throws -> T) -> Task<T, Error> {
        lock.lock()
        let previous = tail
        let task = Task {
            await previous?.value
            return try await operation()
        }
        tail = Task { _ = try? await task.value }
        lock.unlock()
        return task
    }
}

final class CubePipeline: @unchecked Sendable {
    private let serial = SerialTasks()
    private let gate = NSLock()
    private var accepting = false
    private var busy = false
    private var generation = 0
    private var nextMs: Double?
    private var lastCameraStamp: (mediaMs: Double, host: Double)?
    // This reference is also published under gate so cancel can interrupt a
    // worker call without waiting behind the serial queue.
    private var publishedCore: CoreRuntime?
    private var offeredFrames = 0
    private var busyDrops = 0
    private var cadenceSkips = 0

    // The following state belongs exclusively to serial.
    private var core: CoreRuntime?
    private var vision: DeviceVision?
    private var frame = 0
    private var observedTotal = 0
    private var liveError: Error?
    private var replaySource: URL?
    private var replayWasVideo = false
    private var diagnostics = PipelineDiagnostics()

    static func describe(_ error: Error) -> String {
        let ns = error as NSError
        return "\(error.localizedDescription)\n\(ns)\n\(ns.userInfo)"
    }

    private func checkGeneration(_ expected: Int) throws {
        guard gate.withLock({ generation == expected }) else { throw CancellationError() }
    }

    func cancel() {
        gate.lock()
        accepting = false
        generation += 1
        let core = publishedCore
        let interruption = Task { if let core { try await core.cancel() } }
        // New operations wait for worker replacement; interruption itself starts
        // immediately, rather than waiting for a long-running solve.
        _ = serial.enqueue {
            try await interruption.value
            self.vision?.reset()
            self.frame = 0
            self.observedTotal = 0
            self.liveError = nil
            self.replaySource = nil
            self.replayWasVideo = false
        }
        gate.unlock()
    }

    func diagnosticReport() async throws -> PipelineDiagnostics {
        try await serial.enqueue {
            self.diagnostics.liveError = self.liveError.map(Self.describe)
            self.diagnostics.thermalAtReport = ProcessInfo.processInfo.thermalState.rawValue
            if let vision = self.vision {
                self.diagnostics.backendDetails = vision.diagnostics
                    + "\n" + (await self.core?.environmentDescription ?? "WebKit unavailable")
            }
            if let core = self.core, let snapshot = try? await core.call("observationSnapshot"),
               snapshot != "[]" || self.diagnostics.observationData == nil {
                self.diagnostics.observationData = snapshot
            }
            let counts = self.gate.withLock { (self.offeredFrames, self.busyDrops, self.cadenceSkips) }
            self.diagnostics.offeredFrames = counts.0
            self.diagnostics.busyDrops = counts.1
            self.diagnostics.cadenceSkips = counts.2
            return self.diagnostics
        }.value
    }

    private func timed<T>(_ name: String, _ action: () async throws -> T) async throws -> T {
        let start = ProcessInfo.processInfo.systemUptime
        let before = observedTotal
        do {
            let result = try await action()
            recordStage(name, start: start, before: before)
            return result
        } catch {
            recordStage(name, start: start, before: before)
            throw error
        }
    }

    private func recordStage(_ name: String, start: Double, before: Int) {
        let elapsed = (ProcessInfo.processInfo.systemUptime - start) * 1_000
        let count = name.lowercased().hasSuffix("search") ? frame : observedTotal - before
        if let last = diagnostics.stages.last, last.name == name {
            diagnostics.stages[diagnostics.stages.count - 1] = .init(
                name: name, elapsedMs: last.elapsedMs + elapsed, frames: last.frames + count)
        } else {
            diagnostics.stages.append(.init(name: name, elapsedMs: elapsed, frames: count))
        }
    }

    private func loadCore() async throws -> CoreRuntime {
        if let core, await core.isAvailable { return core }
        self.vision = nil
        self.frame = 0
        self.replaySource = nil
        guard let script = Bundle.main.url(forResource: "CubeCore", withExtension: "js") else {
            throw PipelineError.resources
        }
        let source = try String(contentsOf: script, encoding: .utf8)
        let core = try await CoreRuntime.make(source: source)
        self.core = core
        gate.withLock { publishedCore = core }
        return core
    }

    private func load() async throws -> (CoreRuntime, DeviceVision) {
        let core = try await loadCore()
        if let vision { return (core, vision) }
        guard let resources = Bundle.main.resourceURL else { throw PipelineError.resources }
        let vision = try DeviceVision(core: core, models: resources.appendingPathComponent("Models", isDirectory: true))
        self.vision = vision
        return (core, vision)
    }

    @discardableResult
    func prepare() async throws -> String {
        try await serial.enqueue { try await self.load().1.backend }.value
    }

    func newScramble() async throws -> String {
        try await serial.enqueue {
            let core = try await self.loadCore()
            let scramble = try await core.call("scramble")
            guard !scramble.isEmpty else { throw PipelineError.javascript("Could not generate a scramble.") }
            return scramble
        }.value
    }

    func scramblePreview(_ scramble: String) async throws -> String {
        try await serial.enqueue {
            let core = try await self.loadCore()
            return try await core.call("preview", [scramble])
        }.value
    }

    func begin() async throws {
        let task = gate.withLock {
            let expected = generation
            return serial.enqueue {
            try self.checkGeneration(expected)
            let (core, vision) = try await self.load()
            try self.checkGeneration(expected)
            _ = try await core.call("reset")
            try self.checkGeneration(expected)
            vision.startSolve()
            self.frame = 0
            self.observedTotal = 0
            self.liveError = nil
            self.replaySource = nil
            self.replayWasVideo = false
            self.diagnostics = PipelineDiagnostics()
            self.gate.withLock {
                if self.generation == expected {
                    self.offeredFrames = 0
                    self.busyDrops = 0
                    self.cadenceSkips = 0
                    self.nextMs = nil
                    self.lastCameraStamp = nil
                    self.accepting = true
                }
            }
            try self.checkGeneration(expected)
        }
        }
        try await task.value
    }

    func offer(_ image: CVPixelBuffer, at tMs: Double) {
        guard tMs.isFinite else { return }
        gate.lock()
        defer { gate.unlock() }
        guard accepting else { return }
        lastCameraStamp = (tMs, ProcessInfo.processInfo.systemUptime)
        offeredFrames += 1
        guard !busy else { busyDrops += 1; return }
        guard nextMs.map({ tMs + 2 >= $0 }) ?? true else { cadenceSkips += 1; return }
        nextMs = max((nextMs ?? tMs) + 50, tMs)
        busy = true
        let expected = generation
        _ = serial.enqueue {
            defer { self.gate.withLock { self.busy = false } }
            guard (try? self.checkGeneration(expected)) != nil,
                  self.liveError == nil, let vision = self.vision else { return }
            do {
                try await self.timed("Live frame") {
                    try await self.observe(image, tMs, vision: vision, generation: expected)
                }
                try self.checkGeneration(expected)
                self.diagnostics.liveFrames += 1
            } catch {
                if (try? self.checkGeneration(expected)) != nil { self.liveError = error }
            }
        }
    }

    func finish(scramble: String, stopMs: Double, video: URL, videoStartMs: Double, top: String, front: String,
                thorough: Bool = false,
                progress: @escaping @Sendable (ReconstructionProgress) -> Void) async throws -> SolveReport {
        progress(.checkingCapture)
        let task = gate.withLock {
            accepting = false
            let expected = generation
            let stopHost = lastCameraStamp.map { $0.host - ($0.mediaMs - stopMs) / 1_000 }
                ?? ProcessInfo.processInfo.systemUptime
            return serial.enqueue {
            do {
                try self.checkGeneration(expected)
                let (core, vision) = try await self.load()
                try self.checkGeneration(expected)
                self.diagnostics.error = nil
                self.diagnostics.backend = vision.backend
                self.diagnostics.backendDetails = vision.diagnostics
                    + "\n" + (await self.core?.environmentDescription ?? "WebKit unavailable")
                self.diagnostics.stopMs = stopMs
                self.diagnostics.videoStartMs = videoStartMs
                let arguments: [Any] = [scramble, stopMs, top, front]
                if self.replaySource == video {
                    let report = try await self.searchRecording(core, vision, arguments, thorough: thorough,
                        replay: self.replayWasVideo, stopHost: stopHost, generation: expected, progress: progress)
                    try self.checkGeneration(expected)
                    return report
                }
                // Keep the live failure in diagnostics. The recording can still
                // repair its missing timestamps without inventing observations.
                let rangesText = try await core.call("missingRanges", [stopMs])
                try self.checkGeneration(expected)
                let ranges = try JSONDecoder().decode([[Double]].self, from: Data(rangesText.utf8))
                    .filter { $0.count == 2 && $0[0].isFinite && $0[1].isFinite && $0[1] >= $0[0] }
                let empty = self.frame == 0
                if !empty && ranges.isEmpty {
                    self.replaySource = video
                    progress(.searchingLive)
                    let report = try await self.timed("Live search", {
                        try await self.solve(core, vision, arguments, standard: false, replay: false, stopHost: stopHost)
                    })
                    try self.checkGeneration(expected)
                    if let report { return report }
                    throw PipelineError.unsolved(try await self.rejectionReason(core, stopMs: stopMs))
                }

                progress(.findingFrames)
                let started = ProcessInfo.processInfo.systemUptime
                let asset = AVURLAsset(url: video)
                guard let track = try await asset.loadTracks(withMediaType: .video).first else {
                    throw PipelineError.video("No video track was recorded.")
                }
                let timeRange = try await track.load(.timeRange)
                let cutoff = stopMs + 1_000
                let durationMs = timeRange.duration.seconds * 1_000
                let endMs = durationMs.isFinite && durationMs > 0 ? videoStartMs + durationMs : cutoff
                self.diagnostics.videoEndMs = endMs
                self.diagnostics.stages.append(.init(name: "Find video",
                    elapsedMs: (ProcessInfo.processInfo.systemUptime - started) * 1_000, frames: 0))
                try self.checkGeneration(expected)
                let intervals = empty ? [[videoStartMs, min(endMs, cutoff)]] : ranges.map { interval in
                    interval[1] >= stopMs ? [interval[0], min(endMs, cutoff)] : interval
                }
                try await self.timed("Video observation") {
                    try await self.observeRecording(asset, track, range: .init(startMs: videoStartMs, endMs: min(endMs, cutoff)),
                        intervals: intervals, cutoff: cutoff, core: core, vision: vision, empty: empty,
                        generation: expected, progress: progress)
                }
                try self.checkGeneration(expected)
                self.replaySource = video
                self.replayWasVideo = true
                let report = try await self.searchRecording(core, vision, arguments, thorough: thorough,
                    replay: true, stopHost: stopHost, generation: expected, progress: progress)
                try self.checkGeneration(expected)
                return report
            } catch {
                if (try? self.checkGeneration(expected)) != nil { self.diagnostics.error = Self.describe(error) }
                throw error
            }
        }
        }
        return try await task.value
    }

    private func searchRecording(_ core: CoreRuntime, _ vision: DeviceVision, _ arguments: [Any],
                                 thorough: Bool, replay: Bool, stopHost: Double, generation: Int,
                                 progress: @escaping @Sendable (ReconstructionProgress) -> Void) async throws -> SolveReport {
        progress(.searchingReplay)
        let quick = try await timed("Replay search") {
            try await self.solve(core, vision, arguments, standard: false, replay: replay, stopHost: stopHost)
        }
        try checkGeneration(generation)
        if let quick { return quick }
        let stopMs = arguments[1] as! Double
        if thorough, try await attemptReason(core, stopMs: stopMs) == "replay-not-solved" {
            progress(.thoroughSearch)
            let full = try await timed("Thorough search", {
                try await self.solve(core, vision, arguments, standard: true, replay: replay, stopHost: stopHost)
            })
            try checkGeneration(generation)
            if let full { return full }
        }
        throw PipelineError.unsolved(try await rejectionReason(core, stopMs: stopMs))
    }

    private func solve(_ core: CoreRuntime, _ vision: DeviceVision, _ arguments: [Any],
                       standard: Bool, replay: Bool, stopHost: Double) async throws -> SolveReport? {
        diagnostics.observationData = try await core.call("observationSnapshot")
        let text: String
        do {
            text = try await core.call("solve", arguments + [standard])
        } catch {
            if let diagnostic = try? await core.call("diagnostics", [arguments[1]]) {
                diagnostics.observations.append(diagnostic)
            }
            throw error
        }
        if let diagnostic = try? await core.call("diagnostics", [arguments[1]]) {
            diagnostics.observations.append(diagnostic)
        }
        guard let result = try JSONDecoder().decode(CoreReport?.self, from: Data(text.utf8)) else { return nil }
        let count = Int(try await core.call("count")) ?? 0
        return SolveReport(moves: result.moves, states: result.states, phases: result.phases, tips: result.tips,
            totalMs: result.totalMs, postStopMs: max(0, ProcessInfo.processInfo.systemUptime - stopHost) * 1_000,
            backend: vision.backend, observations: count, replayedVideo: replay, penalty: result.penalty)
    }

    private func attemptReason(_ core: CoreRuntime, stopMs: Double) async throws -> String? {
        let text = try await core.call("diagnostics", [stopMs])
        let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
        return (object?["attempt"] as? [String: Any])?["reason"] as? String
    }

    private func rejectionReason(_ core: CoreRuntime, stopMs: Double) async throws -> String {
        switch try await attemptReason(core, stopMs: stopMs) {
        case "finish-not-observed":
            return "No stable solved finish was observed on two distinct frames. Re-read the clip and check whether the finish is visible."
        case "unsolved-state-not-observed":
            return "No clear unsolved state was observed before the finish. A clip showing only a solved cube cannot verify this scramble."
        case "last-turn-not-observed":
            return "The proposed final turn is not distinguished by the visible stickers. A larger search will not fix missing finish evidence."
        default:
            return "The observed move sequence does not solve this scramble. Check the recorded scramble and starting orientation before an optional thorough retry."
        }
    }

    private func observeRecording(_ asset: AVAsset, _ track: AVAssetTrack, range: VideoScanProgress,
                                  intervals: [[Double]], cutoff: Double, core: CoreRuntime, vision: DeviceVision,
                                  empty: Bool, generation: Int,
                                  progress: @escaping @Sendable (ReconstructionProgress) -> Void) async throws {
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
        var nextSampleMs: Double?
        var lastUpdate = ProcessInfo.processInfo.systemUptime
        var intervalIndex = 0
        var activeInterval = -1
        var scanned = 0
        progress(.readingVideo(fraction: 0, frames: 0))
        while true {
            try checkGeneration(generation)
            let next: (CVPixelBuffer?, Double)? = autoreleasepool {
                guard let sample = output.copyNextSampleBuffer() else { return nil }
                let pts = CMSampleBufferGetPresentationTimeStamp(sample).seconds
                return (CMSampleBufferGetImageBuffer(sample), pts)
            }
            guard let (pixels, pts) = next else { break }
            guard pts.isFinite else { continue }
            if first == nil { first = pts }
            let tMs = (pts - (first ?? pts)) * 1_000 + range.startMs
            if tMs > cutoff { break }
            while intervalIndex < intervals.count && tMs > intervals[intervalIndex][1] { intervalIndex += 1 }
            if intervalIndex >= intervals.count { break }
            guard tMs >= intervals[intervalIndex][0], let pixels else { continue }
            if activeInterval != intervalIndex {
                if activeInterval >= 0 && !empty { _ = try await core.call("endRepair") }
                if !empty {
                    vision.reset()
                    _ = try await core.call("beginRepair")
                }
                activeInterval = intervalIndex
                nextSampleMs = nil
            }
            guard tMs > previous, nextSampleMs.map({ tMs + 2 >= $0 }) ?? true else { continue }
            nextSampleMs = max((nextSampleMs ?? tMs) + 50, tMs)
            try await observe(pixels, tMs, vision: vision, generation: generation)
            scanned += 1
            previous = tMs
            let now = ProcessInfo.processInfo.systemUptime
            if now - lastUpdate >= 0.25 {
                progress(.readingVideo(fraction: range.fraction(at: tMs), frames: scanned))
                lastUpdate = now
            }
        }
        if activeInterval >= 0 && !empty { _ = try await core.call("endRepair") }
        if let error = reader.error { throw error }
        if empty && scanned == 0 { throw PipelineError.video("The recording contained no readable frames.") }
        progress(.readingVideo(fraction: range.fraction(at: previous), frames: scanned))
    }

    private func observe(_ pixels: CVPixelBuffer, _ tMs: Double, vision: DeviceVision, generation: Int) async throws {
        try checkGeneration(generation)
        let current = frame
        frame += 1
        observedTotal += 1
        try await vision.observe(pixels, frame: current, tMs: tMs)
        try checkGeneration(generation)
    }
}
