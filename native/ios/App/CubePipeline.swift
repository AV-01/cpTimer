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
    struct Decision: Codable, Sendable {
        struct SamePair: Codable, Sendable {
            let slot: String
            let solvedSlots: [String]
            let playedTurns: Int
            let playedRotations: Int
            let alternativeTurns: Int
            let alternativeRotations: Int
            let moves: [String]
            let states: [String]
        }

        struct PairOrder: Codable, Sendable {
            struct Line: Codable, Sendable {
                let first: String
                let turns: Int
                let rotations: Int
                let score: Int
            }
            let end: Int
            let played: Line
            let alternative: Line
            let moves: [String]
            let states: [String]
        }

        let start: Int
        let end: Int
        let phase: String
        let grade: String
        let basis: String
        let loss: Int?
        let alternativeMoves: [String]
        let alternativeStates: [String]
        let samePair: SamePair?
        let pairOrder: PairOrder?
    }
    let decisions: [Decision]?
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
    let decisions: [SolveReport.Decision]?
    let moves: [SolveReport.Move]
    let states: [String]?
    let phases: [SolveReport.Phase]
    let tips: [SolveReport.Tip]
    let totalMs: Double
    let penalty: String?
}

private enum PipelineError: LocalizedError {
    case resources
    case nativeCore(String)
    case video(String)
    case unsolved(String)

    var errorDescription: String? {
        switch self {
        case .resources: "Cube-Vision needs its bundled Core ML model. Install the complete IPA."
        case let .nativeCore(message): message
        case let .video(message): message
        case let .unsolved(reason): "The recorded moves could not be verified against the scramble. \(reason) The original clip and local diagnostic report are available below; no solve was guessed."
        }
    }
}

private func takeCString(_ ptr: UnsafeMutablePointer<CChar>?) -> String {
    guard let ptr else { return "" }
    defer { cube_core_free_string(ptr) }
    return String(cString: ptr)
}

final class CubePipeline: @unchecked Sendable {
    private let queue = DispatchQueue(label: "app.cptimer.cubevision.vision", qos: .userInitiated)
    private let gate = NSLock()
    private var accepting = false
    private var busy = false
    private var generation = 0
    private var nextMs: Double?
    private var firstLiveMs: Double?
    private var repairInitialFrames = false
    private var lastCameraStamp: (mediaMs: Double, host: Double)?
    private var coreHandle: OpaquePointer?
    private var vision: DeviceVision?
    private var frame = 0
    private var observedTotal = 0
    private var liveError: Error?
    private var replaySource: URL?
    private var replayWasVideo = false
    private var diagnostics = PipelineDiagnostics()
    private var offeredFrames = 0
    private var busyDrops = 0
    private var cadenceSkips = 0

    deinit {
        if let coreHandle { cube_core_destroy(coreHandle) }
    }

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
        let core = coreHandle
        if let core { cube_core_cancel(core) }
        gate.unlock()
        queue.async {
            if let core { cube_core_clear_cancel(core) }
            self.vision?.reset()
            self.frame = 0
            self.observedTotal = 0
            self.liveError = nil
            self.replaySource = nil
            self.replayWasVideo = false
        }
    }

    func diagnosticReport() async throws -> PipelineDiagnostics {
        try await work {
            self.diagnostics.liveError = self.liveError.map(Self.describe)
            self.diagnostics.thermalAtReport = ProcessInfo.processInfo.thermalState.rawValue
            if let vision = self.vision {
                self.diagnostics.backendDetails = vision.diagnostics
            }
            if let core = self.coreHandle {
                let snapshot = takeCString(cube_core_snapshot_json(core))
                if snapshot != "[]" || self.diagnostics.observationData == nil {
                    self.diagnostics.observationData = snapshot
                }
            }
            let counts = self.gate.withLock { (self.offeredFrames, self.busyDrops, self.cadenceSkips) }
            self.diagnostics.offeredFrames = counts.0
            self.diagnostics.busyDrops = counts.1
            self.diagnostics.cadenceSkips = counts.2
            return self.diagnostics
        }
    }

    private func timed<T>(_ name: String, _ action: () throws -> T) rethrows -> T {
        let start = ProcessInfo.processInfo.systemUptime
        let before = observedTotal
        defer {
            let elapsed = (ProcessInfo.processInfo.systemUptime - start) * 1_000
            let count = name.lowercased().hasSuffix("search") ? frame : observedTotal - before
            if let last = diagnostics.stages.last, last.name == name {
                diagnostics.stages[diagnostics.stages.count - 1] = .init(
                    name: name, elapsedMs: last.elapsedMs + elapsed, frames: last.frames + count)
            } else {
                diagnostics.stages.append(.init(name: name, elapsedMs: elapsed, frames: count))
            }
        }
        return try action()
    }

    private func ensureCore() throws -> OpaquePointer {
        if let coreHandle { return coreHandle }
        guard let created = cube_core_create() else {
            throw PipelineError.nativeCore("Could not initialize native cube core.")
        }
        gate.withLock { coreHandle = created }
        return created
    }

    private func load() throws -> (OpaquePointer, DeviceVision) {
        let core = try ensureCore()
        if let vision { return (core, vision) }
        guard let resources = Bundle.main.resourceURL else { throw PipelineError.resources }
        let vision = try DeviceVision(core: core, models: resources.appendingPathComponent("Models", isDirectory: true))
        self.vision = vision
        return (core, vision)
    }

    @discardableResult
    func prepare() async throws -> String {
        try await work { try self.load().1.backend }
    }

    func newScramble() async throws -> String {
        try await work {
            let core = try self.ensureCore()
            let scramble = takeCString(cube_core_scramble(core))
            guard !scramble.isEmpty else { throw PipelineError.nativeCore("Could not generate a scramble.") }
            return scramble
        }
    }

    func scramblePreview(_ scramble: String) async throws -> String {
        try await work {
            _ = try self.ensureCore()
            return takeCString(cube_core_preview(scramble))
        }
    }

    func begin(repairInitialFrames: Bool = false) async throws {
        let expected = gate.withLock { generation }
        try await work {
            try self.checkGeneration(expected)
            let (core, vision) = try self.load()
            try self.checkGeneration(expected)
            cube_core_reset(core)
            vision.startSolve()
            self.frame = 0
            self.observedTotal = 0
            self.liveError = nil
            self.replaySource = nil
            self.replayWasVideo = false
            self.diagnostics = PipelineDiagnostics()
            self.repairInitialFrames = repairInitialFrames
            self.gate.withLock {
                if self.generation == expected {
                    self.offeredFrames = 0
                    self.busyDrops = 0
                    self.cadenceSkips = 0
                    self.nextMs = nil
                    self.firstLiveMs = nil
                    self.lastCameraStamp = nil
                    self.accepting = true
                }
            }
            try self.checkGeneration(expected)
        }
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
        if firstLiveMs == nil { firstLiveMs = tMs }
        busy = true
        let expected = generation
        queue.async {
            defer { self.gate.withLock { self.busy = false } }
            guard (try? self.checkGeneration(expected)) != nil,
                  self.liveError == nil, let vision = self.vision else { return }
            do {
                try self.timed("Live frame") {
                    try self.observe(image, tMs, vision: vision, generation: expected)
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
        let (expected, stopHost) = gate.withLock { () -> (Int, Double) in
            accepting = false
            let host = lastCameraStamp.map { $0.host - ($0.mediaMs - stopMs) / 1_000 }
                ?? ProcessInfo.processInfo.systemUptime
            return (generation, host)
        }

        do {
            enum DirectCheck { case solved(SolveReport); case missingRanges; case finishTail }
            let direct = try await work { () throws -> DirectCheck in
                try self.checkGeneration(expected)
                let (core, vision) = try self.load()
                try self.checkGeneration(expected)
                self.diagnostics.error = nil
                self.diagnostics.backend = vision.backend
                self.diagnostics.backendDetails = vision.diagnostics
                self.diagnostics.stopMs = stopMs
                self.diagnostics.videoStartMs = videoStartMs
                if self.replaySource == video {
                    let report = try self.searchRecording(core, vision, scramble: scramble, stopMs: stopMs,
                        top: top, front: front, thorough: thorough, replay: self.replayWasVideo,
                        stopHost: stopHost, generation: expected, progress: progress)
                    try self.checkGeneration(expected)
                    return .solved(report)
                }
                let rangesText = takeCString(cube_core_missing_ranges_json(core, stopMs))
                let ranges = try JSONDecoder().decode([[Double]].self, from: Data(rangesText.utf8))
                    .filter { $0.count == 2 && $0[0].isFinite && $0[1].isFinite && $0[1] >= $0[0] }
                let empty = self.frame == 0
                if !empty && ranges.isEmpty && !self.repairInitialFrames {
                    progress(.searchingLive)
                    let report = try self.timed("Live search") {
                        try self.solve(core, vision, scramble: scramble, stopMs: stopMs, top: top, front: front,
                            standard: false, replay: false, stopHost: stopHost)
                    }
                    try self.checkGeneration(expected)
                    if let report {
                        self.replaySource = video
                        return .solved(report)
                    }
                    let reason = self.attemptReason(core)
                    if reason == "finish-not-observed" || reason == "last-turn-not-observed" {
                        return .finishTail
                    }
                    self.replaySource = video
                    throw PipelineError.unsolved(self.rejectionReason(core))
                }
                return .missingRanges
            }
            if case let .solved(directReport) = direct {
                return directReport
            }
            let scanTailOnly = {
                if case .finishTail = direct { return true }
                return false
            }()

            progress(.findingFrames)
            let findingStarted = ProcessInfo.processInfo.systemUptime
            let asset = AVURLAsset(url: video)
            guard let track = try await asset.loadTracks(withMediaType: .video).first else {
                throw PipelineError.video("No video track was recorded.")
            }
            let timeRange = try await track.load(.timeRange)
            let cutoff = stopMs + 1_000
            let durationMs = timeRange.duration.seconds * 1_000
            let endMs = durationMs.isFinite && durationMs > 0 ? videoStartMs + durationMs : cutoff

            return try await work {
                try self.checkGeneration(expected)
                let (core, vision) = try self.load()
                self.diagnostics.videoEndMs = endMs
                self.diagnostics.stages.append(.init(name: "Find video",
                    elapsedMs: (ProcessInfo.processInfo.systemUptime - findingStarted) * 1_000, frames: 0))
                if scanTailOnly {
                    let lastObsMs = cube_core_last_t_ms(core)
                    let tailStart = max(videoStartMs, lastObsMs >= 0 ? lastObsMs - 150 : stopMs - 150)
                    let tailEnd = min(endMs, cutoff)
                    guard tailEnd > tailStart + 40 else {
                        self.replaySource = video
                        throw PipelineError.unsolved(self.rejectionReason(core))
                    }
                    try self.timed("Video observation") {
                        try self.observeRecording(asset, track, range: .init(startMs: videoStartMs, endMs: tailEnd),
                            intervals: [[tailStart, tailEnd]], cutoff: cutoff, core: core, vision: vision, empty: false,
                            generation: expected, progress: progress)
                    }
                } else {
                    let rangesText = takeCString(cube_core_missing_ranges_json(core, stopMs))
                    let ranges = try JSONDecoder().decode([[Double]].self, from: Data(rangesText.utf8))
                        .filter { $0.count == 2 && $0[0].isFinite && $0[1].isFinite && $0[1] >= $0[0] }
                    let empty = self.frame == 0
                    let missing = ranges.map { interval in
                        interval[1] >= stopMs ? [interval[0], min(endMs, cutoff)] : interval
                    }
                    let initialEnd = self.repairInitialFrames
                        ? self.gate.withLock { self.firstLiveMs.map { min($0, stopMs) } } : nil
                    let intervals = empty ? [[max(0, videoStartMs), min(endMs, cutoff)]]
                        : SolveTiming.repairIntervals(missing, initialEndMs: initialEnd)
                    try self.timed("Video observation") {
                        try self.observeRecording(asset, track, range: .init(startMs: videoStartMs, endMs: min(endMs, cutoff)),
                            intervals: intervals, cutoff: cutoff, core: core, vision: vision, empty: empty,
                            generation: expected, progress: progress)
                    }
                }
                try self.checkGeneration(expected)
                self.replaySource = video
                self.replayWasVideo = true
                let report = try self.searchRecording(core, vision, scramble: scramble, stopMs: stopMs,
                    top: top, front: front, thorough: thorough, replay: true,
                    stopHost: stopHost, generation: expected, progress: progress)
                try self.checkGeneration(expected)
                return report
            }
        } catch {
            let failure = Self.describe(error)
            _ = try? await work {
                if (try? self.checkGeneration(expected)) != nil { self.diagnostics.error = failure }
            }
            throw error
        }
    }

    private func searchRecording(_ core: OpaquePointer, _ vision: DeviceVision,
                                 scramble: String, stopMs: Double, top: String, front: String,
                                 thorough: Bool, replay: Bool, stopHost: Double, generation: Int,
                                 progress: @escaping @Sendable (ReconstructionProgress) -> Void) throws -> SolveReport {
        progress(.searchingReplay)
        let quick = try timed("Replay search") {
            try solve(core, vision, scramble: scramble, stopMs: stopMs, top: top, front: front,
                standard: false, replay: replay, stopHost: stopHost)
        }
        try checkGeneration(generation)
        if let quick { return quick }
        if thorough, attemptReason(core) == "replay-not-solved" {
            progress(.thoroughSearch)
            let full = try timed("Thorough search") {
                try solve(core, vision, scramble: scramble, stopMs: stopMs, top: top, front: front,
                    standard: true, replay: replay, stopHost: stopHost)
            }
            try checkGeneration(generation)
            if let full { return full }
        }
        throw PipelineError.unsolved(rejectionReason(core))
    }

    private func solve(_ core: OpaquePointer, _ vision: DeviceVision,
                       scramble: String, stopMs: Double, top: String, front: String,
                       standard: Bool, replay: Bool, stopHost: Double) throws -> SolveReport? {
        diagnostics.observationData = takeCString(cube_core_snapshot_json(core))
        let text = takeCString(cube_core_solve_json(core, scramble, stopMs, top, front, standard, 80))
        let meanFit = vision.poseCalls > 0 ? vision.fitTotalMs / Double(vision.poseCalls) : 0
        let diagText = takeCString(cube_core_diagnostics_json(core, stopMs, "native-ane-192",
            Int32(vision.poseCalls), 0, meanFit, vision.fitMaxMs))
        diagnostics.observations.append(diagText)
        diagnostics.backendDetails = vision.diagnostics
        guard let result = try JSONDecoder().decode(CoreReport?.self, from: Data(text.utf8)) else { return nil }
        return SolveReport(decisions: result.decisions, moves: result.moves, states: result.states, phases: result.phases, tips: result.tips,
            totalMs: result.totalMs, postStopMs: max(0, ProcessInfo.processInfo.systemUptime - stopHost) * 1_000,
            backend: vision.backend, observations: Int(cube_core_count(core)),
            replayedVideo: replay, penalty: result.penalty)
    }

    private func attemptReason(_ core: OpaquePointer) -> String {
        guard let ptr = cube_core_last_reason(core) else { return "" }
        return String(cString: ptr)
    }

    private func rejectionReason(_ core: OpaquePointer) -> String {
        switch attemptReason(core) {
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
                                  intervals: [[Double]], cutoff: Double, core: OpaquePointer, vision: DeviceVision,
                                  empty: Bool, generation: Int,
                                  progress: @escaping @Sendable (ReconstructionProgress) -> Void) throws {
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
        while try autoreleasepool(invoking: {
            try checkGeneration(generation)
            guard let sample = output.copyNextSampleBuffer() else { return false }
            let pts = CMSampleBufferGetPresentationTimeStamp(sample).seconds
            guard pts.isFinite else { return true }
            if first == nil { first = pts }
            let tMs = (pts - (first ?? pts)) * 1_000 + range.startMs
            if tMs > cutoff { return false }
            // A hands-free movie starts while armed. Preserve that media offset,
            // but never decode pre-solve hand placement as part of the scramble.
            if tMs < 0 { return true }
            while intervalIndex < intervals.count && tMs > intervals[intervalIndex][1] { intervalIndex += 1 }
            if intervalIndex >= intervals.count { return false }
            guard tMs >= intervals[intervalIndex][0], let pixels = CMSampleBufferGetImageBuffer(sample) else { return true }
            if activeInterval != intervalIndex {
                if activeInterval >= 0 && !empty { cube_core_end_repair(core) }
                if !empty {
                    vision.reset()
                    cube_core_begin_repair(core)
                }
                activeInterval = intervalIndex
                nextSampleMs = nil
            }
            guard tMs > previous, nextSampleMs.map({ tMs + 2 >= $0 }) ?? true else { return true }
            nextSampleMs = max((nextSampleMs ?? tMs) + 50, tMs)
            try observe(pixels, tMs, vision: vision, generation: generation)
            scanned += 1
            previous = tMs
            let now = ProcessInfo.processInfo.systemUptime
            if now - lastUpdate >= 0.25 {
                progress(.readingVideo(fraction: range.fraction(at: tMs), frames: scanned))
                lastUpdate = now
            }
            return true
        }) {}
        if activeInterval >= 0 && !empty { cube_core_end_repair(core) }
        if let error = reader.error { throw error }
        if empty && scanned == 0 { throw PipelineError.video("The recording contained no readable frames.") }
        progress(.readingVideo(fraction: range.fraction(at: previous), frames: scanned))
    }

    private func observe(_ pixels: CVPixelBuffer, _ tMs: Double, vision: DeviceVision, generation: Int) throws {
        try checkGeneration(generation)
        let current = frame
        frame += 1
        observedTotal += 1
        try autoreleasepool { try vision.observe(pixels, frame: current, tMs: tMs) }
        try checkGeneration(generation)
    }

    private func work<T>(_ action: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try autoreleasepool(invoking: action) }) }
        }
    }
}
