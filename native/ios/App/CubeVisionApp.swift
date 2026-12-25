import AVFoundation
import AVKit
import SwiftUI
import UIKit

private extension Bundle {
    var releaseVersionNumber: String? { infoDictionary?["CFBundleShortVersionString"] as? String }
    var buildVersionNumber: String? { infoDictionary?["CFBundleVersion"] as? String }
    var sourceCommit: String? { infoDictionary?["CubeVisionCommit"] as? String }
}

@main
struct CubeVisionApp: App {
    var body: some Scene {
        WindowGroup { SolveScreen() }
    }
}

private struct SavedSolve: Codable {
    let scramble: String
    let videoName: String
    let report: SolveReport
}

private struct SavedCapture: Codable {
    let scramble: String
    let videoName: String
    let createdAt: Date
    let appVersion: String
    var sourceCommit: String?
    var profile: String?
    var computeMode: String?
    var analysisSquareFraction: Double?
    var stopMs: Double?
    var videoStartMs: Double?
    var top: String
    var front: String
    var capture: SolveCamera.Diagnostics?
    var pipeline: PipelineDiagnostics?
    var error: String?
    var saveVideoMs: Double?
    var saveResultMs: Double?
}

@MainActor
private final class SolveController: ObservableObject {
    enum Stage { case loading, ready, switchingCamera, starting, recording, finishing, failed }

    @Published var stage = Stage.loading
    @Published var scramble = ""
    @Published var notice: String?
    @Published var saved: SavedSolve?
    @Published var capture: SavedCapture?
    @Published private(set) var lens: SolveCamera.Lens = .rear
    @Published private(set) var progress = ReconstructionProgress.savingVideo
    @Published private(set) var processingStarted = 0.0
    @Published private(set) var solveClockMs = 0.0
    @Published private(set) var backend = "Preparing engine…"
    private var solveTicker: Task<Void, Never>?

    func startClock() {
        solveTicker?.cancel()
        let start = ProcessInfo.processInfo.systemUptime
        solveTicker = Task { @MainActor in
            while !Task.isCancelled {
                solveClockMs = (ProcessInfo.processInfo.systemUptime - start) * 1_000
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
        }
    }

    @Published var top = "U"
    @Published var front = "F"
    let camera = SolveCamera()
    private let pipeline = CubePipeline()
    private var interrupted = false

    private var folder: URL {
        URL.documentsDirectory.appendingPathComponent("CubeVision", isDirectory: true)
    }
    var savedVideo: URL? { saved.map { folder.appendingPathComponent($0.videoName) } }
    var captureVideo: URL? {
        guard let capture else { return nil }
        let url = folder.appendingPathComponent(capture.videoName)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
    var captureReport: URL? {
        guard let capture else { return nil }
        let url = folder.appendingPathComponent(capture.videoName).deletingPathExtension().appendingPathExtension("json")
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
    var canRetryThorough: Bool {
        capture?.pipeline?.observations.last?.contains("\"reason\":\"replay-not-solved\"") == true
    }
    var orientationValid: Bool {
        let opposite = ["U": "D", "D": "U", "R": "L", "L": "R", "F": "B", "B": "F"]
        return top != front && opposite[top] != front
    }

    func load() async {
        if saved == nil { saved = try? JSONDecoder().decode(SavedSolve.self, from: Data(contentsOf: folder.appendingPathComponent("latest.json"))) }
        if capture == nil {
            capture = try? JSONDecoder().decode(SavedCapture.self,
                from: Data(contentsOf: folder.appendingPathComponent("latest-capture.json")))
        }
        notice = nil
        stage = .loading
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            scramble = try await pipeline.newScramble()
            let currentLens = lens
            let cameraTask = Task { try await camera.configure(lens: currentLens) }
            do {
                backend = try await pipeline.prepare()
                try await cameraTask.value
                stage = .ready
            } catch {
                cameraTask.cancel()
                throw error
            }
        } catch { show(error, stage: .failed) }
    }

    func nextScramble() async {
        guard stage == .ready else { return }
        do { scramble = try await pipeline.newScramble(); notice = nil }
        catch { show(error) }
    }

    func flipCamera() async {
        guard stage == .ready else { return }
        stage = .switchingCamera
        notice = nil
        let next = lens.other
        do {
            try await camera.switchCamera(to: next)
            lens = next
            stage = .ready
        } catch {
            let failure = error
            do {
                try await camera.configure(lens: lens)
                show(failure)
            } catch { show(error, stage: .failed) }
        }
    }

    func start() async {
        guard stage == .ready, orientationValid, !scramble.isEmpty else { return }
        notice = nil
        stage = .starting
        interrupted = false
        do {
            let file = folder.appendingPathComponent(UUID().uuidString + ".mov")
            try await pipeline.begin()
            try await camera.begin(url: file) { [pipeline] in pipeline.offer($0, at: $1) }
            capture = SavedCapture(scramble: scramble, videoName: file.lastPathComponent, createdAt: Date(),
                appVersion: "\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?"))",
                sourceCommit: Bundle.main.sourceCommit, profile: "Guided square", computeMode: "GPU",
                analysisSquareFraction: SolveCamera.analysisSquareFraction,
                top: top, front: front)
            startClock()
            stage = .recording
        } catch { show(error) }
    }

    func stop(interruption: Bool = false) async {
        if interruption { interrupted = true }
        guard stage == .recording else { return }
        progress = .savingVideo
        processingStarted = ProcessInfo.processInfo.systemUptime
        solveTicker?.cancel()
        stage = .finishing
        do {
            let clip = try await camera.stop()
            solveClockMs = clip.stopMs
            capture?.stopMs = clip.stopMs
            capture?.videoStartMs = clip.videoStartMs
            capture?.capture = clip.diagnostics
            capture?.saveVideoMs = (ProcessInfo.processInfo.systemUptime - processingStarted) * 1_000
            progress = .checkingCapture
            try await persistCapture()
            guard !interrupted else {
                capture?.error = "Capture was interrupted; no reconstruction was attempted."
                try await persistCapture()
                notice = "Capture was interrupted. The original local clip and report are available below."
                stage = .ready
                return
            }
            await reconstructCapture(thorough: false)
        } catch {
            capture?.capture = await camera.diagnosticReport()
            await recordFailure(error)
        }
    }

    func retry(thorough: Bool) async {
        guard stage == .ready, orientationValid, capture?.stopMs != nil else { return }
        capture?.top = top
        capture?.front = front
        stage = .finishing
        notice = nil
        processingStarted = ProcessInfo.processInfo.systemUptime
        await reconstructCapture(thorough: thorough)
    }

    private func reconstructCapture(thorough: Bool) async {
        guard let captured = capture, let stopMs = captured.stopMs,
              let videoStartMs = captured.videoStartMs, let video = captureVideo else {
            await recordFailure(NSError(domain: "CubeVision.Capture", code: 1,
                userInfo: [NSLocalizedDescriptionKey: "The original clip or its recording timestamps are unavailable."]))
            return
        }
        // The original MOV is already finalized. Free camera/preview resources
        // while the GPU and hardware decoder work on reconstruction.
        await camera.pauseForProcessing()
        let activity = AsyncStream.makeStream(of: ReconstructionProgress.self, bufferingPolicy: .bufferingNewest(1))
        let updates = Task { @MainActor in
            for await update in activity.stream { progress = update }
        }
        defer {
            activity.continuation.finish()
            updates.cancel()
        }
        do {
            let report = try await pipeline.finish(scramble: captured.scramble, stopMs: stopMs, video: video,
                videoStartMs: videoStartMs, top: captured.top, front: captured.front, thorough: thorough) { update in
                    activity.continuation.yield(update)
                }
            activity.continuation.finish()
            await updates.value
            progress = .savingResult
            let savingStarted = ProcessInfo.processInfo.systemUptime
            let result = SavedSolve(scramble: captured.scramble, videoName: captured.videoName, report: report)
            try JSONEncoder().encode(result).write(to: folder.appendingPathComponent("latest.json"), options: .atomic)
            saved = result
            capture?.saveResultMs = (ProcessInfo.processInfo.systemUptime - savingStarted) * 1_000
            capture?.error = nil
            try await persistCapture()
            await restorePreview()
            await nextScramble()
        } catch { await recordFailure(error) }
    }

    private func persistCapture() async throws {
        capture?.pipeline = try await pipeline.diagnosticReport()
        guard let capture else { return }
        let report = folder.appendingPathComponent(capture.videoName).deletingPathExtension().appendingPathExtension("json")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(capture)
        try data.write(to: report, options: .atomic)
        try data.write(to: folder.appendingPathComponent("latest-capture.json"), options: .atomic)
    }

    private func recordFailure(_ error: Error) async {
        capture?.error = CubePipeline.describe(error)
        do { try await persistCapture() }
        catch {
            notice = "\(capture?.error ?? "")\nCould not save the local report:\n\(CubePipeline.describe(error))"
            await restorePreview()
            return
        }
        show(error)
        await restorePreview()
    }

    private func restorePreview() async {
        do {
            try await camera.configure(lens: lens)
            stage = .ready
        } catch { show(error, stage: .failed) }
    }

    private func show(_ error: Error, stage: Stage = .ready) {
        notice = CubePipeline.describe(error)
        self.stage = stage
    }
}

private struct SolveScreen: View {
    @StateObject private var model = SolveController()
    @Environment(\.scenePhase) private var scenePhase
    @State private var reviewing = false
    @State private var reviewURL: URL?

    private let colors = [("U", "White"), ("D", "Yellow"), ("F", "Green"), ("B", "Blue"), ("R", "Red"), ("L", "Orange")]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("CubeVision").font(.title2.bold())
                Text("v\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?"))")
                    .font(.largeTitle.monospacedDigit().bold())
                    .accessibilityLabel("App version \(Bundle.main.releaseVersionNumber ?? "?"), build \(Bundle.main.buildVersionNumber ?? "?")")
                Text("Guided square · GPU mode").font(.headline)
                Text("Commit \(Bundle.main.sourceCommit ?? "local")").font(.caption.monospaced())
                Text("Scramble with white on top and green in front.").font(.caption)
                DisclosureGroup("Engine details") {
                    Text(model.backend).font(.caption.monospaced()).textSelection(.enabled)
                }
                if model.stage != .recording && model.stage != .finishing {
                    Text(model.scramble).font(.body.monospaced()).textSelection(.enabled)
                }
                if model.stage == .recording || model.stage == .finishing {
                    // Elapsed recording time; stays at the final time during processing.
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Solve time").font(.caption)
                        TimelineView(.periodic(from: .now, by: 0.05)) { _ in
                            Text(String(format: "%.1f s", model.solveClockMs / 1000)).font(.title2.monospacedDigit().bold())
                        }
                    }.accessibilityLabel("Recording clock")
                }
                if let notice = model.notice { Text(notice).foregroundStyle(.red).textSelection(.enabled) }
                controls
                HStack {
                    Text("\(model.lens.rawValue) camera").font(.headline)
                    Spacer()
                    Button("Switch to \(model.lens.other.rawValue.lowercased()) camera", systemImage: "arrow.triangle.2.circlepath.camera") {
                        Task { await model.flipCamera() }
                    }
                    .disabled(model.stage != .ready)
                }
                CameraPreview(session: model.camera.session)
                    .id(model.lens)
                    .aspectRatio(1, contentMode: .fit)
                    .overlay {
                        GeometryReader { geometry in
                            Rectangle()
                                .strokeBorder(.white, lineWidth: 2)
                                .frame(width: geometry.size.width * SolveCamera.analysisSquareFraction,
                                       height: geometry.size.height * SolveCamera.analysisSquareFraction)
                                .position(x: geometry.size.width / 2, y: geometry.size.height / 2)
                        }
                        .allowsHitTesting(false)
                    }
                    .clipped()
                    .accessibilityLabel("\(model.lens.rawValue) camera preview, unmirrored")
                    .accessibilityHint("The centered square guide is the analysis area.")
                Text("Center the cube inside the square with a small margin. Keep the whole cube inside throughout the solve. Only the guide is analyzed; the full camera frame is saved for recovery and review.")
                    .font(.caption)
                orientation
                if let capture = model.capture, model.stage != .recording, model.stage != .starting {
                    captureDetails(capture)
                }
                if let solve = model.saved { results(solve) }
            }.padding()
        }
        .task { await model.load() }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { UIApplication.shared.isIdleTimerDisabled = true }
            if phase == .background {
                UIApplication.shared.isIdleTimerDisabled = false
                Task { await model.stop(interruption: true) }
            }
        }
        .persistentSystemOverlays(.hidden)
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureSession.wasInterruptedNotification, object: model.camera.session)) { _ in
            Task { await model.stop(interruption: true) }
        }
        .sheet(isPresented: $reviewing) {
            if let url = reviewURL { VideoPlayer(player: AVPlayer(url: url)).ignoresSafeArea() }
        }
    }

    @ViewBuilder private var controls: some View {
        switch model.stage {
        case .loading: ProgressView("Preparing camera and bundled models…")
        case .switchingCamera: ProgressView("Switching camera…")
        case .ready:
            Button("Start recording") { Task { await model.start() } }
                .buttonStyle(.borderedProminent).disabled(!model.orientationValid || model.scramble.isEmpty)
            Button("New scramble") { Task { await model.nextScramble() } }
            Text("Start with white up and green toward you, or set the starting orientation below. Keep the scrambled cube and the solved finish visible for two frames before setting it down.").font(.caption)
        case .starting: ProgressView("Starting camera recording…")
        case .recording: Button("Stop and reconstruct") { Task { await model.stop() } }.buttonStyle(.borderedProminent)
        case .finishing: ReconstructionStatus(progress: model.progress, started: model.processingStarted)
        case .failed: Button("Retry setup") { Task { await model.load() } }
        }
    }

    private var orientation: some View {
        DisclosureGroup("Starting orientation · white up / green front by default") {
            Text("These are the colors facing up and toward YOU at the first turn, not the camera's visible sides. Match how you hold the scrambled cube. For a local retry, set the orientation used in that clip.")
                .font(.caption)
            LabeledContent("Top face") {
                Picker("Top face", selection: $model.top) {
                    ForEach(colors, id: \.0) { Text($0.1).tag($0.0) }
                }.labelsHidden()
            }
            LabeledContent("Face toward you") {
                Picker("Face toward you", selection: $model.front) {
                    ForEach(colors, id: \.0) { Text($0.1).tag($0.0) }
                }.labelsHidden()
            }
            if !model.orientationValid { Text("Choose two adjacent faces.").font(.caption).foregroundStyle(.red) }
        }
        .disabled(model.stage != .ready)
    }

    private func captureDetails(_ capture: SavedCapture) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider()
            Text("Latest capture · kept on this iPhone").font(.headline)
            Text(capture.scramble).font(.caption.monospaced()).textSelection(.enabled)
            if let profile = capture.profile {
                Text(profile + (capture.computeMode.map { " · \($0) mode" } ?? ""))
                    .font(.caption)
            }
            Text("Files → On My iPhone → CubeVision 1.3 → CubeVision. Nothing is uploaded automatically.")
                .font(.caption)
            if let video = model.captureVideo {
                Button("Play original clip") { reviewURL = video; reviewing = true }
                ShareLink("Share original clip", item: video)
            }
            if let report = model.captureReport {
                ShareLink("Share local diagnostic report", item: report)
            }
            if let timing = capture.saveVideoMs {
                Text("Save recording: \(timing / 1000, specifier: "%.2f") s").font(.caption.monospacedDigit())
            }
            if let timing = capture.saveResultMs {
                Text("Save solve result: \(timing / 1000, specifier: "%.3f") s").font(.caption.monospacedDigit())
            }
            if let pipeline = capture.pipeline {
                Text("Live: \(pipeline.liveFrames) analyzed / \(pipeline.offeredFrames) offered · \(pipeline.busyDrops) busy drops · \(pipeline.cadenceSkips) cadence skips")
                    .font(.caption)
                ForEach(Array(pipeline.stages.enumerated()), id: \.offset) { _, stage in
                    Text("\(stage.name): \(stage.elapsedMs / 1000, specifier: "%.2f") s · \(stage.frames) frames")
                        .font(.caption.monospacedDigit())
                }
                DisclosureGroup("Complete engine and observation diagnostics") {
                    Text(pipeline.backendDetails).font(.caption.monospaced()).textSelection(.enabled)
                    if let error = pipeline.liveError { Text(error).font(.caption.monospaced()).textSelection(.enabled) }
                    ForEach(Array(pipeline.observations.enumerated()), id: \.offset) { _, observation in
                        Text(observation).font(.caption.monospaced()).textSelection(.enabled)
                    }
                }
            }
            if let camera = capture.capture {
                Text("Camera: \(camera.recordedFrames) recorded / \(camera.receivedFrames) delivered · \(camera.captureDrops) capture drops · \(camera.writerBackpressureDrops) writer drops · max gap \(camera.maxFrameGapMs, specifier: "%.0f") ms")
                    .font(.caption)
            }
            if capture.error != nil, capture.stopMs != nil {
                Button("Retry clip with selected starting orientation") { Task { await model.retry(thorough: false) } }
                    .disabled(model.stage != .ready || !model.orientationValid)
                if model.canRetryThorough {
                    Button("Thorough local retry (slower)") { Task { await model.retry(thorough: true) } }
                        .disabled(model.stage != .ready || !model.orientationValid)
                }
            }
        }
    }

    private func results(_ solve: SavedSolve) -> some View {
        let report = solve.report
        return VStack(alignment: .leading, spacing: 8) {
            Divider()
            Text("Last solve").font(.headline)
            Text(solve.scramble).font(.caption.monospaced())
            Text("\(report.moves.count) moves • solve \(report.totalMs / 1000, specifier: "%.2f") s • \(report.postStopMs / 1000, specifier: "%.2f") s after Stop • \(report.observations) observations")
            Text(report.backend + (report.replayedVideo ? " • video re-read" : " • processed during recording") + " • v\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?"))").font(.caption)
            if let penalty = report.penalty, penalty != "OK" { Text(penalty).font(.caption) }
            Button("Play saved video") { reviewURL = model.savedVideo; reviewing = true }
            Text(report.moves.map(\.move).joined(separator: " ")).font(.body.monospaced()).textSelection(.enabled)
            Text(report.moves.map { "\($0.move) \(String(format: "%.2f", max(0, $0.endMs) / 1000))s" }.joined(separator: " · "))
                .font(.caption.monospaced()).textSelection(.enabled)
            Text("CFOP").font(.headline)
            ForEach(Array(report.phases.enumerated()), id: \.offset) { _, phase in
                let label = [phase.label, phase.caseName].compactMap { $0 }.joined(separator: " · ")
                Text("\(label) — \(phase.durationMs / 1000, specifier: "%.2f") s, \(phase.moveCount) moves")
                if !phase.algorithm.isEmpty { Text(phase.algorithm).font(.caption.monospaced()).textSelection(.enabled) }
            }
            Text("Coach").font(.headline)
            if report.tips.isEmpty { Text("No clear improvement flagged for this solve.") }
            ForEach(Array(report.tips.enumerated()), id: \.offset) { _, tip in
                Text(tip.title).bold()
                Text(tip.detail)
            }
        }
    }
}

private struct ReconstructionStatus: View {
    let progress: ReconstructionProgress
    let started: Double

    private var label: String {
        switch progress {
        case .savingVideo: "Saving recording…"
        case .checkingCapture: "Checking frames analyzed during recording…"
        case .searchingLive: "Reconstructing from live analysis…"
        case .searchingReplay: "Reconstructing from the saved recording…"
        case .findingFrames, .readingVideo: "Reading the saved recording…"
        case .thoroughSearch: "Trying a more thorough move search…"
        case .savingResult: "Saving reconstruction and coaching…"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.headline)
            if case let .readingVideo(fraction, frames) = progress {
                ProgressView(value: fraction).accessibilityLabel("Video read")
                Text("\(Int(fraction * 100))% of video read · \(frames) frames analyzed").font(.caption)
            } else {
                // Move search can retry. There's no useful percent complete.
                ProgressView().accessibilityLabel(label)
            }
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                let seconds = max(0, Int(ProcessInfo.processInfo.systemUptime - started))
                Text("\(seconds) s since Stop").font(.caption.monospacedDigit())
            }
        }
    }
}

private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    final class Surface: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }

        override func layoutSubviews() {
            super.layoutSubviews()
            if let connection = preview.connection { SolveCamera.orientPortrait(connection) }
        }
    }
    func makeUIView(context: Context) -> Surface {
        let surface = Surface()
        surface.backgroundColor = .black
        // A square aspect-fill view shows the centered min(width, height)
        // square of the physically portrait, unmirrored camera frame.
        surface.preview.videoGravity = .resizeAspectFill
        surface.preview.session = session
        return surface
    }
    func updateUIView(_ surface: Surface, context: Context) {
        if let connection = surface.preview.connection { SolveCamera.orientPortrait(connection) }
    }
}
