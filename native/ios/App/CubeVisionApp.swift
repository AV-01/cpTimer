import AVFoundation
import AVKit
import SwiftUI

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
    enum Stage { case loading, ready, starting, recording, finishing, failed }

    @Published var stage = Stage.loading
    @Published var scramble = ""
    @Published var notice: String?
    @Published var saved: SavedSolve?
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
            async let permission: Void = camera.configure()
            async let models: Void = pipeline.prepare()
            _ = try await (permission, models)
            stage = .ready
        } catch { show(error, stage: .failed) }
    }

    func nextScramble() async {
        guard stage == .ready else { return }
        do { scramble = try await pipeline.newScramble(); notice = nil }
        catch { show(error) }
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
            stage = .recording
        } catch { show(error) }
    }

    func stop(interruption: Bool = false) async {
        if interruption { interrupted = true }
        guard stage == .recording else { return }
        stage = .finishing
        let current = scramble
        do {
            let clip = try await camera.stop()
            guard !interrupted else {
                notice = "Capture was interrupted. The local video was kept; start a new solve."
                stage = .ready
                return
            }
            let report = try await pipeline.finish(scramble: current, stopMs: clip.stopMs, video: clip.url,
                videoStartMs: clip.videoStartMs, top: top, front: front)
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
                Text("Cube-Vision").font(.title.bold())
                Text("Scramble with white on top and green in front.").font(.caption)
                Text(model.scramble).font(.body.monospaced()).textSelection(.enabled)
                CameraPreview(session: model.camera.session)
                    .frame(height: 280).clipped().accessibilityLabel("Rear camera preview")
                HStack {
                    Picker("Solving top", selection: $model.top) {
                        ForEach(colors, id: \.0) { Text($0.1).tag($0.0) }
                    }
                    Picker("Solving front", selection: $model.front) {
                        ForEach(colors, id: \.0) { Text($0.1).tag($0.0) }
                    }
                }.disabled(model.stage != .ready)
                if let notice = model.notice { Text(notice).foregroundStyle(.red) }
                controls
                if let solve = model.saved { results(solve) }
            }.padding()
        }
        .task { await model.load() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { Task { await model.stop(interruption: true) } }
        }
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
        case .ready:
            Button("Start recording") { Task { await model.start() } }
                .buttonStyle(.borderedProminent).disabled(!model.orientationValid || model.scramble.isEmpty)
            Button("New scramble") { Task { await model.nextScramble() } }
            Text("Keep the scrambled cube in view before the first turn and briefly after Stop.").font(.caption)
        case .starting: ProgressView("Starting camera recording…")
        case .recording: Button("Stop and reconstruct") { Task { await model.stop() } }.buttonStyle(.borderedProminent)
        case .finishing: ProgressView("Reconstructing on this iPhone…")
        case .failed: Button("Retry setup") { Task { await model.load() } }
        }
    }

    private func results(_ solve: SavedSolve) -> some View {
        let report = solve.report
        return VStack(alignment: .leading, spacing: 8) {
            Divider()
            Text("Last solve").font(.headline)
            Text(solve.scramble).font(.caption.monospaced())
            Text("\(report.moves.count) moves • \(report.postStopMs / 1000, specifier: "%.2f") s after Stop • \(report.observations) observations")
            Text(report.backend + (report.replayedVideo ? " • video re-read" : " • processed during recording")).font(.caption)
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
        if let connection = surface.preview.connection, connection.isVideoRotationAngleSupported(90) {
            connection.videoRotationAngle = 90
        }
    }
}
