import AVFoundation
import CoreVideo
import XCTest
@testable import CubeVision

/// A genuine simulator replay of the production reconstruction path.
///
/// `testFinishScansSyntheticClipThenRefusesUnverifiedResult` writes a tiny synthetic
/// local MOV (16 dark, non-cube BGRA frames, 160×240, distinct 100 ms presentation
/// timestamps) into temporary storage with `AVAssetWriter`, then drives the public
/// `CubePipeline.finish(scramble:stopMs:video:videoStartMs:top:front:progress:)` with
/// `videoStartMs == 0` and a stop timestamp relative to the clip. The core
/// (`CubeCore.js` in a WebKit worker) and the compiled Core ML pose model are loaded exactly as in
/// production (`prepare()`/`newScramble()`); inference is real and nothing is mocked.
/// Because the pixels contain no cube, the pipeline must scan the recording and
/// refuse a result at the finish-evidence gate, without automatically running a
/// slow standard search. The clip is untouched; diagnostic snapshots stay local.
///
/// Usage:
/// ```
/// native/ios/prepare-models.mjs                     # populate Generated/Models first
/// xcodegen generate                                  # pick up this file in CubeVisionTests
/// xcodebuild test -project CubeVision.xcodeproj -scheme CubeVision \
///   -destination 'platform=iOS Simulator,name=iPhone 16'
/// ```
/// The clip is bounded to 16 frames of 160×240 pixels. Selected frames use the
/// actual 192 px pose model rather than
/// a mocked detector or canned reconstruction.
///
/// Limitations: this verifies the offline replay flow end to end on a simulator with
/// synthetic pixels. It cannot measure a physical iPhone's ANE or camera timing, so
/// the reported ~2 s per analyzed frame on device stays the authoritative performance
/// observation; this test is a correctness gate, not a benchmark.
final class SimulatorReplayTests: XCTestCase {

    // MARK: - Synthetic clip replay

    func testFinishScansSyntheticClipThenRefusesUnverifiedResult() async throws {
        // Includes cold simulator WebKit/codec startup, not a phone speed budget.
        // Keep all replay/refusal/cache/cancellation assertions and a finite cap.
        executionTimeAllowance = 120
        try requireBundledRuntime()

        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("SimulatorReplayTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }

        let clip = folder.appendingPathComponent("synthetic.mov")
        try SyntheticClip.write(to: clip, frames: 16, width: 160, height: 240)

        // The staged directory holds exactly the generated clip before the replay.
        let staged = try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted()
        XCTAssertEqual(staged, ["synthetic.mov"])

        let pipeline = CubePipeline()
        try await pipeline.prepare()
        let scramble = try await pipeline.newScramble()

        let log = ProgressLog()
        // videoStartMs 0 and a stop 1 s into the ~1.6 s clip, i.e. stopMs relative to the
        // recording like a real solve stop. The cutoff (stopMs + 1 s) covers the clip.
        let outcome = await replay(pipeline: pipeline, scramble: scramble, stopMs: 1_000, video: clip,
            videoStartMs: 0, top: "U", front: "F") { log.record($0) }

        // Unverified pixels must end in the explicit refusal, never a fabricated result.
        XCTAssertNil(outcome.report, "A synthetic non-cube clip must not produce a SolveReport.")
        let failure = try XCTUnwrap(outcome.failure)
        XCTAssertTrue(failure.localizedDescription.contains("could not be verified"),
            "Expected the unsolved refusal, got: \(failure.localizedDescription)")

        let events = log.snapshot()
        assertReplayScan(events, maxFrames: 16)
        XCTAssertFalse(events.contains(.thoroughSearch), "Missing finish evidence must not trigger a slow search.")
        XCTAssertEqual(events.last, .searchingReplay)
        XCTAssertTrue(failure.localizedDescription.contains("No stable solved finish"))
        let diagnostic = try await pipeline.diagnosticReport()
        XCTAssertEqual(diagnostic.stopMs, 1_000)
        XCTAssertEqual(diagnostic.videoStartMs, 0)
        XCTAssertTrue(diagnostic.stages.contains { $0.name == "Video observation" && $0.frames > 0 })
        XCTAssertTrue(diagnostic.observations.last?.contains("finish-not-observed") == true)
        XCTAssertTrue(diagnostic.error?.contains("could not be verified") == true)
        XCTAssertFalse(diagnostic.backendDetails.isEmpty)

        let retryLog = ProgressLog()
        let retried = await replay(pipeline: pipeline, scramble: scramble, stopMs: 1_000, video: clip,
            videoStartMs: 0, top: "D", front: "B") { retryLog.record($0) }
        XCTAssertNil(retried.report)
        XCTAssertNotNil(retried.failure)
        XCTAssertFalse(retryLog.snapshot().contains(.findingFrames), "Orientation retry must reuse already analyzed frames.")
        let retriedDiagnostics = try await pipeline.diagnosticReport()
        XCTAssertEqual(retriedDiagnostics.stages.filter { $0.name == "Video observation" }.count, 1)

        // Cancellation replaces the worker and a new capture can start normally.
        pipeline.cancel()
        try await pipeline.begin()
        let recoveredScramble = try await pipeline.newScramble()
        XCTAssertFalse(recoveredScramble.isEmpty)
        let recoveredDiagnostics = try await pipeline.diagnosticReport()
        XCTAssertEqual(recoveredDiagnostics.liveFrames, 0)

        // No export/upload: the clip is kept and nothing is written next to it.
        XCTAssertTrue(FileManager.default.fileExists(atPath: clip.path))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted(), staged)
    }

    // MARK: - Opt-in local labeled clip (never required in CI)
    //
    // Replays a real recording (for example copied from a device's Documents/CubeVision
    // folder) through the same production path, to see progress and search behavior with
    // genuine footage. Stage the clip plus a sidecar label:
    //
    //   /abs/path/clip.mov
    //   /abs/path/clip.mov.json
    //     {"scramble":"R U2 F' ...","stopMs":1000,"videoStartMs":0,"top":"U","front":"F"}
    //
    // then run only this test with the environment variable set:
    //
    //   CUBEVISION_REPLAY_CLIP=/abs/path/clip.mov \
    //   xcodebuild test ... -only-testing:CubeVisionTests/SimulatorReplayTests/testOptionalLabeledClipReplay
    //
    // Without the variable this test is skipped, so CI never needs the clip. A returned
    // report means the core verified it against the labeled scramble (the production
    // solve rejects unverified moves); otherwise the same explicit refusal applies.

    func testOptionalLabeledClipReplay() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let clipPath = environment["CUBEVISION_REPLAY_CLIP"], !clipPath.isEmpty else {
            throw XCTSkip("Opt-in only: point CUBEVISION_REPLAY_CLIP at a labeled local clip (see the staging comment in this test).")
        }
        try requireBundledRuntime()
        let clip = URL(fileURLWithPath: clipPath)
        XCTAssertTrue(FileManager.default.fileExists(atPath: clipPath), "CUBEVISION_REPLAY_CLIP does not exist: \(clipPath)")
        let folderStaged = try FileManager.default.contentsOfDirectory(atPath: clip.deletingLastPathComponent().path).sorted()

        // Label staging: the sidecar JSON next to the clip, environment variables as fallback.
        struct Label: Decodable {
            let scramble: String?
            let stopMs: Double?
            let videoStartMs: Double?
            let top: String?
            let front: String?
        }
        let sidecar = URL(fileURLWithPath: clipPath + ".json")
        let label: Label? = FileManager.default.fileExists(atPath: sidecar.path)
            ? try JSONDecoder().decode(Label.self, from: Data(contentsOf: sidecar)) : nil
        let scramble = try XCTUnwrap(label?.scramble ?? environment["CUBEVISION_REPLAY_SCRAMBLE"],
            "Label the clip with its scramble via \(sidecar.path) or CUBEVISION_REPLAY_SCRAMBLE.")
        for token in scramble.split(separator: " ") {
            XCTAssertNotNil(token.range(of: "^[UDLRFB]['2]?$", options: .regularExpression), "Illegal scramble move: \(token)")
        }
        let stopMs = label?.stopMs ?? environment["CUBEVISION_REPLAY_STOP_MS"].flatMap { Double($0) } ?? 1_000
        let videoStartMs = label?.videoStartMs ?? 0
        let top = label?.top ?? "U", front = label?.front ?? "F"

        let pipeline = CubePipeline()
        try await pipeline.prepare()
        let log = ProgressLog()
        let outcome = await replay(pipeline: pipeline, scramble: scramble, stopMs: stopMs, video: clip,
            videoStartMs: videoStartMs, top: top, front: front) { log.record($0) }
        let events = log.snapshot()
        assertReplayScan(events, maxFrames: .max)

        if let report = outcome.report {
            // Verified against the labeled scramble by the production core itself.
            XCTAssertTrue(report.replayedVideo)
            XCTAssertFalse(report.moves.isEmpty)
            XCTAssertFalse(report.backend.isEmpty)
            XCTAssertGreaterThan(report.observations, 0)
        } else {
            let failure = try XCTUnwrap(outcome.failure)
            XCTAssertTrue(failure.localizedDescription.contains("could not be verified"),
                "Expected the unsolved refusal, got: \(failure.localizedDescription)")
            XCTAssertFalse(events.contains(.thoroughSearch))
            XCTAssertEqual(events.last, .searchingReplay)
        }
        // The pipeline never touches the source clip's folder.
        XCTAssertTrue(FileManager.default.fileExists(atPath: clipPath))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: clip.deletingLastPathComponent().path).sorted(), folderStaged)
    }

    // MARK: - Helpers

    private struct ReplayOutcome {
        let report: SolveReport?
        let failure: Error?
    }

    /// Thread-safe: `finish` reports progress from its own vision queue.
    private final class ProgressLog: @unchecked Sendable {
        private let lock = NSLock()
        private var events: [ReconstructionProgress] = []

        func record(_ event: ReconstructionProgress) {
            lock.lock()
            defer { lock.unlock() }
            events.append(event)
        }

        func snapshot() -> [ReconstructionProgress] {
            lock.lock()
            defer { lock.unlock() }
            return events
        }
    }

    private func replay(pipeline: CubePipeline, scramble: String, stopMs: Double, video: URL, videoStartMs: Double,
                        top: String, front: String, progress: @escaping @Sendable (ReconstructionProgress) -> Void) async -> ReplayOutcome {
        do {
            let report = try await pipeline.finish(scramble: scramble, stopMs: stopMs, video: video,
                videoStartMs: videoStartMs, top: top, front: front, progress: progress)
            return ReplayOutcome(report: report, failure: nil)
        } catch { return ReplayOutcome(report: nil, failure: error) }
    }

    private func requireBundledRuntime() throws {
        _ = try XCTUnwrap(Bundle.main.url(forResource: "CubeCore", withExtension: "js"),
            "CubeCore.js is missing from the app bundle; build the CubeVision target with its Generated resources.")
        let models = try XCTUnwrap(Bundle.main.resourceURL, "The test host has no bundle resources.")
            .appendingPathComponent("Models", isDirectory: true)
        for name in ["cube-pose-192.mlmodelc"] {
            XCTAssertTrue(FileManager.default.fileExists(atPath: models.appendingPathComponent(name).path),
                "\(name) is missing; run native/ios/prepare-models.mjs so Generated/Models is populated.")
        }
    }

    /// The replay path every consumer of `finish` must see: capture check, frame finding,
    /// a real scan with `.readingVideo` media progress, then a move search. The production
    /// scan throws a video error when it reads no frames, so reaching `.searchingReplay`
    /// proves at least one frame was decoded and observed.
    private func assertReplayScan(_ events: [ReconstructionProgress], maxFrames: Int,
                                 file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertGreaterThanOrEqual(events.count, 4, "checkingCapture, findingFrames, a scan tick, a search",
            file: file, line: line)
        XCTAssertEqual(events.first, .checkingCapture, file: file, line: line)
        XCTAssertTrue(events.contains(.findingFrames), file: file, line: line)
        // No live camera frame was ever offered, so the pipeline must take the replay path.
        XCTAssertFalse(events.contains(.searchingLive), file: file, line: line)
        // The pipeline itself has no export stage; those live in the app controller.
        XCTAssertFalse(events.contains(.savingVideo), file: file, line: line)
        XCTAssertFalse(events.contains(.savingResult), file: file, line: line)

        let scan = events.compactMap { event -> (fraction: Double, frames: Int)? in
            guard case let .readingVideo(fraction, frames) = event else { return nil }
            return (fraction: fraction, frames: frames)
        }
        XCTAssertFalse(scan.isEmpty, "The scan never reported progress.", file: file, line: line)
        XCTAssertEqual(scan.first?.fraction, 0, "The scan starts from a zero tick.", file: file, line: line)
        XCTAssertEqual(scan.first?.frames, 0, file: file, line: line)
        let frames = scan.map(\.frames)
        XCTAssertEqual(frames, frames.sorted(), "Frame counts must not go backwards.", file: file, line: line)
        XCTAssertLessThanOrEqual(frames.last ?? 0, maxFrames, "More frames observed than the clip contains.", file: file, line: line)
        for tick in scan {
            XCTAssertTrue(tick.fraction.isFinite && tick.fraction >= 0 && tick.fraction <= 1,
                "Scan fraction out of range: \(tick.fraction)", file: file, line: line)
        }
        // Mid-scan ticks (throttled to one per 0.25 s in production) carry live counts and
        // media-relative progress once at least two frames were observed.
        if scan.count > 1, let last = scan.last {
            XCTAssertGreaterThan(last.frames, 0, file: file, line: line)
            if last.frames >= 2 { XCTAssertGreaterThan(last.fraction, 0, file: file, line: line) }
        }
        XCTAssertTrue(events.contains(.searchingReplay), file: file, line: line)
    }
}

/// Writes a tiny MOV of dark non-cube BGRA frames with distinct presentation timestamps.
private enum SyntheticClip {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    static func write(to url: URL, frames: Int, width: Int, height: Int) throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
        ])
        input.expectsMediaDataInRealTime = false
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: width,
                kCVPixelBufferHeightKey as String: height,
            ])
        guard writer.canAdd(input) else { throw Failure(message: "The simulator writer rejected the synthetic video input.") }
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? Failure(message: "Could not start writing the synthetic clip.") }
        writer.startSession(atSourceTime: .zero)

        let deadline = Date().addingTimeInterval(10)
        for index in 0..<frames {
            // Bounded backpressure wait; a 16-frame clip never needs longer.
            while !input.isReadyForMoreMediaData {
                guard Date() < deadline else { throw Failure(message: "The synthetic clip encoder stalled.") }
                Thread.sleep(forTimeInterval: 0.02)
            }
            guard let pool = adaptor.pixelBufferPool else {
                throw writer.error ?? Failure(message: "The synthetic clip has no pixel buffer pool.")
            }
            var pixel: CVPixelBuffer?
            guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixel) == kCVReturnSuccess, let buffer = pixel else {
                throw writer.error ?? Failure(message: "Could not create a synthetic BGRA frame.")
            }
            paint(buffer, index: index)
            // Distinct 100 ms timestamps: frame 0 at 0 s, frame 15 at 1.5 s.
            guard adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(index), timescale: 10)) else {
                throw writer.error ?? Failure(message: "Could not append synthetic frame \(index).")
            }
        }
        input.markAsFinished()
        let finished = DispatchSemaphore(value: 0)
        writer.finishWriting { finished.signal() }
        guard finished.wait(timeout: .now() + 30) == .success, writer.status == .completed else {
            throw writer.error ?? Failure(message: "The synthetic clip did not finish writing within 30 s.")
        }
    }

    /// Near-black noise: each frame carries its index in the blue channel plus a faint
    /// diagonal gradient, so frames are distinguishable but nothing resembles a cube
    /// for the real detector.
    private static func paint(_ buffer: CVPixelBuffer, index: Int) {
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
        let rows = CVPixelBufferGetHeight(buffer), columns = CVPixelBufferGetWidth(buffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        let tint = UInt8(truncatingIfNeeded: index &* 8)
        let line = base.assumingMemoryBound(to: UInt8.self)
        for row in 0..<rows {
            for column in 0..<columns {
                let offset = row * bytesPerRow + column * 4
                line[offset + 0] = tint                                    // B: frame index
                line[offset + 1] = UInt8((row + column) % 32)              // G: faint gradient
                line[offset + 2] = 0                                       // R
                line[offset + 3] = 255                                     // A
            }
        }
    }
}
