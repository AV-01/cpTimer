import AVFoundation
import Foundation

final class SolveCamera: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    struct Recording: Sendable {
        let url: URL
        let stopMs: Double
        let videoStartMs: Double
    }

    let session = AVCaptureSession()
    private let output = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "app.cptimer.cubevision.capture", qos: .userInitiated)
    private var configured = false
    private var take: Take?

    private final class Take {
        let url: URL
        let start: CMTime
        let offer: (CVPixelBuffer, Double) -> Void
        var writer: AVAssetWriter?
        var input: AVAssetWriterInput?
        var first: CMTime?
        var failed: Error?
        var stopping = false
        var count = 0

        init(url: URL, start: CMTime, offer: @escaping (CVPixelBuffer, Double) -> Void) {
            self.url = url
            self.start = start
            self.offer = offer
        }
    }

    func configure() async throws {
        let allowed: Bool
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: allowed = true
        case .notDetermined: allowed = await AVCaptureDevice.requestAccess(for: .video)
        default: allowed = false
        }
        guard allowed else { throw Self.error("Allow camera access in Settings to record a solve.") }
        try await work {
            if !self.configured { try self.configureSession() }
            if !self.session.isRunning { self.session.startRunning() }
            guard self.session.isRunning else { throw Self.error("Could not start the rear camera.") }
        }
    }

    private func configureSession() throws {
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
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else {
            throw Self.error("No rear camera is available.")
        }
        let input = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(input) else { throw Self.error("Could not attach the rear camera.") }
        session.addInput(input)
        if session.canSetSessionPreset(.hd1280x720) { session.sessionPreset = .hd1280x720 }
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        output.alwaysDiscardsLateVideoFrames = true
        guard session.canAddOutput(output) else { throw Self.error("Could not attach the recording stream.") }
        session.addOutput(output)
        guard let connection = output.connection(with: .video), connection.isVideoRotationAngleSupported(90) else {
            throw Self.error("Portrait recording is unavailable for this camera format.")
        }
        connection.videoRotationAngle = 90
        output.setSampleBufferDelegate(self, queue: queue)
        configured = true
    }

    func begin(url: URL, offer: @escaping (CVPixelBuffer, Double) -> Void) async throws {
        try await work {
            guard self.session.isRunning, !self.session.isInterrupted, self.take == nil else {
                throw Self.error("The camera is not ready to start a new recording.")
            }
            self.take = Take(url: url, start: self.now(), offer: offer)
        }
    }

    func stop() async throws -> Recording {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard let take = self.take, !take.stopping else {
                    continuation.resume(throwing: Self.error("No active recording."))
                    return
                }
                take.stopping = true
                let stopMs = (self.now() - take.start).seconds * 1_000
                self.queue.asyncAfter(deadline: .now() + .milliseconds(1_650)) {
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
                            videoStartMs: (first - take.start).seconds * 1_000))
                    }
                }
            }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let take, take.failed == nil, CMSampleBufferDataIsReady(sample),
              let pixels = CMSampleBufferGetImageBuffer(sample) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        guard pts.isNumeric, pts >= take.start else { return }
        do {
            if take.writer == nil { try startWriter(take, at: pts, pixels: pixels) }
            if let input = take.input, input.isReadyForMoreMediaData {
                guard input.append(sample) else { throw take.writer?.error ?? Self.error("A camera frame could not be recorded.") }
                if take.first == nil { take.first = pts }
                take.count += 1
            }
            // The analysis queue accepts or drops without blocking recording.
            take.offer(pixels, (pts - take.start).seconds * 1_000)
        } catch { take.failed = error }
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
