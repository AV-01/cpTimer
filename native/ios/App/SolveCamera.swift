import AVFoundation
import Foundation

final class SolveCamera: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    // The full portrait frame is recorded; inference uses its lower half.

    enum Lens: String, Sendable {
        case rear = "Rear", front = "Front"

        var other: Self { self == .rear ? .front : .rear }
        var position: AVCaptureDevice.Position { self == .rear ? .back : .front }
    }

    struct Diagnostics: Codable, Sendable {
        var receivedFrames = 0
        var recordedFrames = 0
        var captureDrops = 0
        var captureDropReasons: [String: Int] = [:]
        var writerBackpressureDrops = 0
        var firstFrameMs: Double?
        var lastFrameMs: Double?
        var maxFrameGapMs = 0.0
        var width = 0
        var height = 0
        var error: String?
    }

    struct Recording: Sendable {
        let url: URL
        let stopMs: Double
        let videoStartMs: Double
        let diagnostics: Diagnostics
    }

    let session = AVCaptureSession()
    private let output = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "app.cptimer.cubevision.capture", qos: .userInitiated)
    private var configured = false
    private var take: Take?
    private var lastDiagnostics = Diagnostics()
    private let observerLock = NSLock()
    private var frameObserver: (@Sendable (CVPixelBuffer, Double) -> Void)?

    /// Observes preview frames too; the disabled feature installs no observer.
    func setFrameObserver(_ observer: (@Sendable (CVPixelBuffer, Double) -> Void)?) {
        observerLock.withLock { frameObserver = observer }
    }

    func diagnosticReport() async -> Diagnostics {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: self.take?.diagnostics ?? self.lastDiagnostics) }
        }
    }

    private final class Take {
        let url: URL
        var timing: SolveTiming
        let offer: (CVPixelBuffer, Double) -> Void
        var writer: AVAssetWriter?
        var input: AVAssetWriterInput?
        var first: CMTime?
        var failed: Error?
        var stopping = false
        var count = 0
        var diagnostics = Diagnostics()

        init(url: URL, start: CMTime, armed: Bool, offer: @escaping (CVPixelBuffer, Double) -> Void) {
            self.url = url
            timing = SolveTiming(recordingStart: start.seconds, armed: armed)
            self.offer = offer
        }
    }

    func configure(lens: Lens) async throws {
        let allowed: Bool
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: allowed = true
        case .notDetermined: allowed = await AVCaptureDevice.requestAccess(for: .video)
        default: allowed = false
        }
        guard allowed else { throw Self.error("Allow camera access in Settings to record a solve.") }
        try await work {
            if !self.configured { try self.configureSession(lens: lens) }
            if !self.session.isRunning { self.session.startRunning() }
            guard self.session.isRunning else { throw Self.error("Could not start the camera.") }
        }
    }

    func pauseForProcessing() async {
        await withCheckedContinuation { continuation in
            queue.async {
                if self.session.isRunning { self.session.stopRunning() }
                continuation.resume()
            }
        }
    }

    func switchCamera(to lens: Lens) async throws {
        try await work {
            guard self.take == nil, self.configured,
                  let previous = self.session.inputs.first as? AVCaptureDeviceInput else {
                throw Self.error("Switch the camera before starting a recording.")
            }
            guard previous.device.position != lens.position else { return }
            // Make the input before touching the running session so a failure
            // leaves the existing camera working.
            let replacement = try Self.makeInput(lens)
            self.session.beginConfiguration()
            defer { self.session.commitConfiguration() }
            self.session.removeInput(previous)
            do {
                try self.addInput(replacement, lens: lens)
                try self.configureVideoConnection()
            } catch {
                if self.session.inputs.contains(replacement) { self.session.removeInput(replacement) }
                do {
                    try self.addInput(previous, lens: lens.other)
                    try self.configureVideoConnection()
                } catch {
                    self.session.inputs.forEach(self.session.removeInput)
                    self.session.removeOutput(self.output)
                    self.configured = false
                }
                throw error
            }
        }
    }

    private func configureSession(lens: Lens) throws {
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        // Roll back a failed setup so permission changes/retries can configure
        // the same session rather than accumulating duplicate inputs/outputs.
        defer {
            if !configured {
                session.inputs.forEach(session.removeInput)
                session.outputs.forEach(session.removeOutput)
            }
        }
        try addInput(Self.makeInput(lens), lens: lens)
        if session.canSetSessionPreset(.hd1280x720) { session.sessionPreset = .hd1280x720 }
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        output.alwaysDiscardsLateVideoFrames = true
        guard session.canAddOutput(output) else { throw Self.error("Could not attach the recording stream.") }
        session.addOutput(output)
        try configureVideoConnection()
        output.setSampleBufferDelegate(self, queue: queue)
        configured = true
    }

    private static func makeInput(_ lens: Lens) throws -> AVCaptureDeviceInput {
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: lens.position) else {
            throw error("The \(lens.rawValue.lowercased()) camera isn't available.")
        }
        return try AVCaptureDeviceInput(device: device)
    }

    private func addInput(_ input: AVCaptureDeviceInput, lens: Lens) throws {
        guard session.canAddInput(input) else { throw Self.error("Could not attach the \(lens.rawValue.lowercased()) camera.") }
        session.addInput(input)
    }

    static func orientPortrait(_ connection: AVCaptureConnection) {
        if connection.isVideoRotationAngleSupported(90) { connection.videoRotationAngle = 90 }
        // Cube turns are handed. Don't let the front camera mirror the input.
        if connection.isVideoMirroringSupported {
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = false
        }
        // Avoid an independently stabilized/cropped field of view between
        // the preview guide and the full frames delivered for analysis.
        if connection.isVideoStabilizationSupported {
            connection.preferredVideoStabilizationMode = .off
        }
    }

    private func configureVideoConnection() throws {
        guard let connection = output.connection(with: .video), connection.isVideoRotationAngleSupported(90) else {
            throw Self.error("Portrait recording is unavailable for this camera format.")
        }
        Self.orientPortrait(connection)
    }

    func begin(url: URL, armed: Bool = false, offer: @escaping (CVPixelBuffer, Double) -> Void) async throws {
        try await work {
            guard self.session.isRunning, !self.session.isInterrupted, self.take == nil else {
                throw Self.error("The camera is not ready to start a new recording.")
            }
            self.take = Take(url: url, start: self.now(), armed: armed, offer: offer)
        }
    }

    /// The provisional movie already contains the lift while Vision confirms it.
    /// No cube observations are offered before this logical origin is installed.
    func activate(at timestamp: Double) async throws -> Double {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    guard let take = self.take, !take.stopping else {
                        throw Self.error("No armed recording.")
                    }
                    let now = self.now().seconds
                    let offset = (timestamp - take.timing.recordingStart) * 1_000
                    try take.timing.activate(at: timestamp, now: now)
                    take.diagnostics.firstFrameMs = take.diagnostics.firstFrameMs.map { $0 - offset }
                    take.diagnostics.lastFrameMs = take.diagnostics.lastFrameMs.map { $0 - offset }
                    continuation.resume(returning: take.timing.milliseconds(at: now))
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    func discardPreparedRecording() async throws {
        try await work {
            guard let take = self.take, take.timing.solveStart == nil else { return }
            self.take = nil
            take.writer?.cancelWriting()
            if FileManager.default.fileExists(atPath: take.url.path) {
                try FileManager.default.removeItem(at: take.url)
            }
        }
    }

    func stop(at timestamp: Double? = nil) async throws -> Recording {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard let take = self.take, !take.stopping else {
                    continuation.resume(throwing: Self.error("No active recording."))
                    return
                }
                let stopMs: Double
                do {
                    let now = self.now().seconds
                    stopMs = try take.timing.stopMilliseconds(at: timestamp ?? now, now: now)
                } catch {
                    continuation.resume(throwing: error)
                    return
                }
                take.stopping = true
                self.queue.asyncAfter(deadline: .now() + .milliseconds(600)) {
                    self.lastDiagnostics = take.diagnostics
                    self.take = nil
                    guard let writer = take.writer, let input = take.input, let first = take.first, take.count > 1 else {
                        take.writer?.cancelWriting()
                        continuation.resume(throwing: take.failed ?? Self.error("The camera did not record enough video."))
                        return
                    }
                    guard writer.status == .writing else {
                        continuation.resume(throwing: writer.error ?? Self.error("The video recorder stopped unexpectedly."))
                        return
                    }
                    input.markAsFinished()
                    writer.finishWriting {
                        guard writer.status == .completed else {
                            continuation.resume(throwing: writer.error ?? Self.error("Could not save the recording."))
                            return
                        }
                        if let failed = take.failed { continuation.resume(throwing: failed); return }
                        continuation.resume(returning: Recording(url: take.url, stopMs: stopMs,
                            videoStartMs: take.timing.milliseconds(at: first.seconds), diagnostics: take.diagnostics))
                    }
                }
            }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard CMSampleBufferDataIsReady(sample),
              let pixels = CMSampleBufferGetImageBuffer(sample) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        guard pts.isNumeric else { return }
        observerLock.withLock { frameObserver }?(pixels, pts.seconds)
        guard let take, take.failed == nil, pts.seconds >= take.timing.recordingStart else { return }
        let tMs = take.timing.milliseconds(at: pts.seconds)
        take.diagnostics.receivedFrames += 1
        take.diagnostics.width = CVPixelBufferGetWidth(pixels)
        take.diagnostics.height = CVPixelBufferGetHeight(pixels)
        if let previous = take.diagnostics.lastFrameMs {
            take.diagnostics.maxFrameGapMs = max(take.diagnostics.maxFrameGapMs, tMs - previous)
        }
        if take.diagnostics.firstFrameMs == nil { take.diagnostics.firstFrameMs = tMs }
        take.diagnostics.lastFrameMs = tMs
        do {
            if take.writer == nil { try startWriter(take, at: pts, pixels: pixels) }
            if let input = take.input, input.isReadyForMoreMediaData {
                // Save the original full-frame sample, not the analysis ROI.
                guard input.append(sample) else { throw take.writer?.error ?? Self.error("A camera frame could not be recorded.") }
                if take.first == nil { take.first = pts }
                take.count += 1
                take.diagnostics.recordedFrames += 1
            } else {
                take.diagnostics.writerBackpressureDrops += 1
            }
            // The analysis queue accepts or drops without blocking recording.
            if take.timing.solveStart != nil, tMs >= 0 { take.offer(pixels, tMs) }
        } catch {
            take.failed = error
            take.diagnostics.error = CubePipeline.describe(error)
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didDrop sample: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let take else { return }
        take.diagnostics.captureDrops += 1
        let reason = CMGetAttachment(sample, key: kCMSampleBufferAttachmentKey_DroppedFrameReason, attachmentModeOut: nil)
            .map { String(describing: $0) } ?? "Unspecified"
        take.diagnostics.captureDropReasons[reason, default: 0] += 1
    }

    private func startWriter(_ take: Take, at pts: CMTime, pixels: CVPixelBuffer) throws {
        let writer = try AVAssetWriter(outputURL: take.url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: CVPixelBufferGetWidth(pixels), AVVideoHeightKey: CVPixelBufferGetHeight(pixels),
        ])
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw Self.error("The camera format could not be encoded.") }
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? Self.error("Could not start saving video.") }
        writer.startSession(atSourceTime: pts)
        take.writer = writer
        take.input = input
    }

    private func now() -> CMTime { CMClockGetTime(session.synchronizationClock ?? CMClockGetHostTimeClock()) }

    private func work(_ action: @escaping () throws -> Void) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            queue.async { continuation.resume(with: Result { try action() }) }
        }
    }

    private static func error(_ message: String) -> NSError {
        NSError(domain: "CubeVision.Camera", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
