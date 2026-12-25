import AVFoundation
import AVKit
import SwiftUI
import UIKit

private extension Bundle {
    var releaseVersionNumber: String? { infoDictionary?["CFBundleShortVersionString"] as? String }
    var buildVersionNumber: String? { infoDictionary?["CFBundleVersion"] as? String }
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

@MainActor
private final class SolveController: ObservableObject {
    enum Stage { case loading, ready, switchingCamera, starting, recording, finishing, failed }

    @Published var stage = Stage.loading
    @Published var scramble = ""
    @Published var notice: String?
    @Published var saved: SavedSolve?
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

    @Published var top = "D"
    @Published var front = "B"
    let camera = SolveCamera()
    private let pipeline = CubePipeline()
    private var interrupted = false

    private var folder: URL {
        URL.documentsDirectory.appendingPathComponent("CubeVision", isDirectory: true)
    }
    var savedVideo: URL? { saved.map { folder.appendingPathComponent($0.videoName) } }
    var orientationValid: Bool {
        let opposite = ["U": "D", "D": "U", "R": "L", "L": "R", "F": "B", "B": "F"]
        return top != front && opposite[top] != front
    }

    func load() async {
        if saved == nil { saved = try? JSONDecoder().decode(SavedSolve.self, from: Data(contentsOf: folder.appendingPathComponent("latest.json"))) }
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
        let current = scramble
        let activity = AsyncStream.makeStream(of: ReconstructionProgress.self, bufferingPolicy: .bufferingNewest(1))
        let updates = Task { @MainActor in
            for await update in activity.stream { progress = update }
        }
        defer {
            activity.continuation.finish()
            updates.cancel()
        }
        do {
            let clip = try await camera.stop()
            guard !interrupted else {
                notice = "Capture was interrupted. The local video was kept; start a new solve."
                stage = .ready
                return
            }
            let report = try await pipeline.finish(scramble: current, stopMs: clip.stopMs, video: clip.url,
                videoStartMs: clip.videoStartMs, top: top, front: front) { update in
                    activity.continuation.yield(update)
                }
            activity.continuation.finish()
            await updates.value
            progress = .savingResult
            let result = SavedSolve(scramble: current, videoName: clip.url.lastPathComponent, report: report)
            try JSONEncoder().encode(result).write(to: folder.appendingPathComponent("latest.json"), options: .atomic)
            saved = result
            stage = .ready
            await nextScramble()
        } catch { show(error) }
    }

    private func show(_ error: Error, stage: Stage = .ready) {
        notice = error.localizedDescription
        self.stage = stage
    }
}

private struct SolveScreen: View {
    @StateObject private var model = SolveController()
    @Environment(\.scenePhase) private var scenePhase
    @State private var reviewing = false

    private let colors = [("U", "White"), ("D", "Yellow"), ("F", "Green"), ("B", "Blue"), ("R", "Red"), ("L", "Orange")]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .firstTextBaseline) {
                    Text("Cube-Vision").font(.title.bold())
                    Spacer()
                    Text("v\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?"))")
                        .font(.subheadline.monospacedDigit().bold())
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .background(.thinMaterial, in: Capsule())
                        .accessibilityLabel("App version")
                }
                Text("Scramble with white on top and green in front.").font(.caption)
                Text("Engine: \(model.backend)").font(.caption.monospaced())
                    .foregroundStyle(model.backend.localizedCaseInsensitiveContains("CPU") ? .orange : .secondary)
                    .lineLimit(2)
                Text(model.scramble).font(.body.monospaced()).textSelection(.enabled)
                if model.stage == .recording || model.stage == .finishing {
                    // Elapsed recording time; stays at the final time during processing.
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Solve time").font(.caption)
                        TimelineView(.periodic(from: .now, by: 0.05)) { _ in
                            Text(String(format: "%.1f s", model.solveClockMs / 1000)).font(.title2.monospacedDigit().bold())
                        }
                    }.accessibilityLabel("Recording clock")
                }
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
                    .frame(height: 280).clipped().accessibilityLabel("\(model.lens.rawValue) camera preview")
                if let notice = model.notice { Text(notice).foregroundStyle(.red) }
                controls
                orientation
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
            if let url = model.savedVideo { VideoPlayer(player: AVPlayer(url: url)).ignoresSafeArea() }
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
            Text("Keep the scrambled cube in view before the first turn and briefly after Stop.").font(.caption)
        case .starting: ProgressView("Starting camera recording…")
        case .recording: Button("Stop and reconstruct") { Task { await model.stop() } }.buttonStyle(.borderedProminent)
        case .finishing: ReconstructionStatus(progress: model.progress, started: model.processingStarted)
        case .failed: Button("Retry setup") { Task { await model.load() } }
        }
    }

    private var orientation: some View {
        DisclosureGroup("Cube orientation (optional)") {
            Text("Only change this if you start solving with different colors facing up or toward you. It tells the app how to label the reconstructed turns.")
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

    private func results(_ solve: SavedSolve) -> some View {
        let report = solve.report
        return VStack(alignment: .leading, spacing: 8) {
            Divider()
            Text("Last solve").font(.headline)
            Text(solve.scramble).font(.caption.monospaced())
            Text("\(report.moves.count) moves • solve \(report.totalMs / 1000, specifier: "%.2f") s • \(report.postStopMs / 1000, specifier: "%.2f") s after Stop • \(report.observations) observations")
            Text(report.backend + (report.replayedVideo ? " • video re-read" : " • processed during recording") + " • v\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?"))").font(.caption)
            if let penalty = report.penalty, penalty != "OK" { Text(penalty).font(.caption) }
            Button("Play saved video") { reviewing = true }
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
    }
    func makeUIView(context: Context) -> Surface {
        let surface = Surface()
        surface.backgroundColor = .black
        surface.preview.videoGravity = .resizeAspect
        surface.preview.session = session
        return surface
    }
    func updateUIView(_ surface: Surface, context: Context) {
        if let connection = surface.preview.connection { SolveCamera.orientPortrait(connection) }
    }
}
