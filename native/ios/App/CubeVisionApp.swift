import AVFoundation
import AVKit
import SceneKit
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
    var stopMs: Double?
    var videoStartMs: Double?
    var timerInput: String?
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
    enum Stage { case loading, ready, switchingCamera, arming, starting, recording, finishing, failed }

    @Published var stage = Stage.loading { didSet { refreshHandInput() } }
    @Published var scramble = ""
    @Published private(set) var scrambleFacelets = ""
    @Published var notice: String?
    @Published var fullError: String?
    @Published var saved: SavedSolve?
    @Published var capture: SavedCapture?
    @Published private(set) var lens: SolveCamera.Lens = .front
    @Published var showingResult = false { didSet { refreshHandInput() } }
    private var reconstructionCancelled = false
    @Published private(set) var progress = ReconstructionProgress.savingVideo
    @Published private(set) var processingStarted = 0.0
    @Published private(set) var solveClockMs = 0.0
    @Published private(set) var backend = "Preparing engine…"
    private var solveTicker: Task<Void, Never>?

    func startClock(elapsedMs: Double = 0) {
        solveTicker?.cancel()
        let start = ProcessInfo.processInfo.systemUptime - elapsedMs / 1_000
        solveTicker = Task { @MainActor in
            while !Task.isCancelled {
                solveClockMs = (ProcessInfo.processInfo.systemUptime - start) * 1_000
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
        }
    }

    @Published var top = "U" { didSet { timerInput.reset(); refreshHandInput() } }
    @Published var front = "F" { didSet { timerInput.reset(); refreshHandInput() } }
    let camera = SolveCamera()
    lazy var timerInput = TimerInputCoordinator(camera: camera)
    private let pipeline = CubePipeline()
    private var interrupted = false
    private var handSurfaceAvailable = true
    private var preparedVideo: URL?
    private var handEventTask: Task<Void, Never>?

    init() {
        timerInput.onEvent = { [weak self] event, generation in
            self?.enqueueHandEvent(event, generation: generation)
        }
    }

    func setHandSurfaceAvailable(_ available: Bool) {
        handSurfaceAvailable = available
        refreshHandInput()
    }

    private func refreshHandInput() {
        timerInput.setAvailable(handSurfaceAvailable && !showingResult && orientationValid && !scramble.isEmpty
            && (stage == .ready || stage == .arming || stage == .recording))
    }

    private func enqueueHandEvent(_ event: TableHandsEvent, generation: Int) {
        let previous = handEventTask
        handEventTask = Task { @MainActor [weak self] in
            await previous?.value
            guard let self, self.timerInput.generation == generation else { return }
            await self.handleHandEvent(event, generation: generation)
        }
    }

    private func handleHandEvent(_ event: TableHandsEvent, generation: Int) async {
        switch event {
        case .armed:
            guard stage == .ready, orientationValid, !scramble.isEmpty else { return }
            stage = .arming
            notice = nil
            fullError = nil
            let file = folder.appendingPathComponent(UUID().uuidString + ".mov")
            preparedVideo = file
            do {
                // Start the original movie before waiting for the lift confirmation.
                try await camera.begin(url: file, armed: true) { [pipeline] in pipeline.offer($0, at: $1) }
                try await pipeline.begin(repairInitialFrames: true)
                if timerInput.generation != generation { await discardArmedRecording() }
            } catch {
                await discardArmedRecording()
                show(error)
                timerInput.reset()
            }
        case .disarmed:
            if stage == .arming { await discardArmedRecording() }
        case let .start(timestamp):
            guard stage == .arming, let file = preparedVideo else { return }
            do {
                let elapsed = try await camera.activate(at: timestamp)
                preparedVideo = nil
                beginCaptureRecord(file: file, input: "table-hands")
                startClock(elapsedMs: elapsed)
                stage = .recording
                if timerInput.generation != generation || !handSurfaceAvailable {
                    await stop(interruption: true)
                }
            } catch {
                await discardArmedRecording()
                show(error)
                timerInput.reset()
            }
        case let .stop(timestamp):
            await stop(at: timestamp)
        }
    }

    private func discardArmedRecording() async {
        guard preparedVideo != nil else { return }
        do { try await camera.discardPreparedRecording() }
        catch { notice = "Could not remove the unused armed recording: \(error.localizedDescription)" }
        preparedVideo = nil
        pipeline.cancel()
        if stage == .arming { stage = .ready }
    }

    private func beginCaptureRecord(file: URL, input: String) {
        interrupted = false
        reconstructionCancelled = false
        showingResult = false
        capture = SavedCapture(scramble: scramble, videoName: file.lastPathComponent, createdAt: Date(),
            appVersion: "\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?"))",
            sourceCommit: Bundle.main.sourceCommit, profile: "Lower half / ANE mixed-fp16 / C++17 native core", computeMode: backend,
            timerInput: input, top: top, front: front)
    }

    private var folder: URL {
        URL.documentsDirectory.appendingPathComponent("CubeVision", isDirectory: true)
    }
    var savedVideo: URL? { saved.map { folder.appendingPathComponent($0.videoName) } }
    var captureVideo: URL? {
        guard let capture, capture.stopMs != nil else { return nil }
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
            scrambleFacelets = try await pipeline.scramblePreview(scramble)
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
        timerInput.reset()
        do {
            scramble = try await pipeline.newScramble()
            scrambleFacelets = try await pipeline.scramblePreview(scramble)
            notice = nil
        }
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
        guard stage == .ready, !timerInput.enabled, orientationValid, !scramble.isEmpty else { return }
        notice = nil
        fullError = nil
        stage = .starting
        interrupted = false
        reconstructionCancelled = false
        showingResult = false
        do {
            let file = folder.appendingPathComponent(UUID().uuidString + ".mov")
            try await pipeline.begin()
            try await camera.begin(url: file) { [pipeline] in pipeline.offer($0, at: $1) }
            beginCaptureRecord(file: file, input: "screen")
            startClock()
            stage = .recording
            if !handSurfaceAvailable { await stop(interruption: true) }
        } catch { show(error) }
    }

    func stop(interruption: Bool = false, at timestamp: Double? = nil) async {
        if interruption { interrupted = true }
        guard stage == .recording else { return }
        progress = .savingVideo
        processingStarted = ProcessInfo.processInfo.systemUptime
        solveTicker?.cancel()
        stage = .finishing
        do {
            let clip = try await camera.stop(at: timestamp)
            showingResult = !interruption
            solveClockMs = clip.stopMs
            capture?.stopMs = clip.stopMs
            capture?.videoStartMs = clip.videoStartMs
            capture?.capture = clip.diagnostics
            capture?.saveVideoMs = (ProcessInfo.processInfo.systemUptime - processingStarted) * 1_000
            progress = .checkingCapture
            try await persistCapture()
            guard !interrupted, !reconstructionCancelled else {
                capture?.error = reconstructionCancelled ? "Reconstruction cancelled." : "Capture was interrupted; no reconstruction was attempted."
                try await persistCapture()
                notice = reconstructionCancelled ? "Reconstruction cancelled. The original clip is saved." : "Capture was interrupted. The original clip is saved."
                await restorePreview()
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
        reconstructionCancelled = false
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
            guard !reconstructionCancelled else {
                capture?.error = "Reconstruction cancelled."
                try? await persistCapture()
                notice = "Reconstruction cancelled. The original clip is saved."
                await restorePreview()
                return
            }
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
        } catch {
            if reconstructionCancelled {
                capture?.error = "Reconstruction cancelled."
                try? await persistCapture()
                notice = "Reconstruction cancelled. The original clip is saved."
                await restorePreview()
            } else { await recordFailure(error) }
        }
    }

    func cancelReconstruction() {
        guard stage == .finishing else { return }
        reconstructionCancelled = true
        pipeline.cancel()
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
            if showingResult { await camera.pauseForProcessing() }
            else { try await camera.configure(lens: lens) }
            stage = .ready
        } catch { show(error, stage: .failed) }
    }

    func nextSolve() async {
        guard stage == .ready else { return }
        stage = .loading
        do {
            try await camera.configure(lens: lens)
            stage = .ready
            await nextScramble()
            showingResult = false
        } catch { show(error, stage: .failed) }
    }

    private func show(_ error: Error, stage: Stage = .ready) {
        notice = error.localizedDescription
        fullError = CubePipeline.describe(error)
        self.stage = stage
    }
}

private struct SolveScreen: View {
    @StateObject private var model = SolveController()
    @Environment(\.scenePhase) private var scenePhase
    @State private var armed = false
    @State private var holdStarted: Date?
    @State private var details = false
    @State private var reconstruction = false
    @State private var reviewing = false
    @State private var reviewURL: URL?

    private var handSurfaceAvailable: Bool {
        scenePhase == .active && !details && !reconstruction && !reviewing
    }

    private let colors = [("U", "White"), ("D", "Yellow"), ("F", "Green"), ("B", "Blue"), ("R", "Red"), ("L", "Orange")]

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if model.showingResult {
                resultScreen
            } else {
                cameraScreen
            }
        }
        .foregroundStyle(.white)
        .preferredColorScheme(.dark)
        .task { await model.load() }
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            model.setHandSurfaceAvailable(handSurfaceAvailable)
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            model.setHandSurfaceAvailable(false)
        }
        .onChange(of: scenePhase) { _, phase in
            UIApplication.shared.isIdleTimerDisabled = phase == .active
            if phase != .active { holdStarted = nil; armed = false }
            model.setHandSurfaceAvailable(handSurfaceAvailable)
            if phase != .active { Task { await model.stop(interruption: true) } }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureSession.wasInterruptedNotification, object: model.camera.session)) { _ in
            model.setHandSurfaceAvailable(false)
            Task { await model.stop(interruption: true) }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVCaptureSession.interruptionEndedNotification, object: model.camera.session)) { _ in
            model.setHandSurfaceAvailable(handSurfaceAvailable)
        }
        .onChange(of: details) { _, _ in model.setHandSurfaceAvailable(handSurfaceAvailable) }
        .onChange(of: reconstruction) { _, _ in model.setHandSurfaceAvailable(handSurfaceAvailable) }
        .onChange(of: reviewing) { _, _ in model.setHandSurfaceAvailable(handSurfaceAvailable) }
        .sheet(isPresented: $details) { detailsScreen }
        .sheet(isPresented: $reconstruction) {
            if let solve = model.saved { ReconstructionView(report: solve.report) }
        }
        .sheet(isPresented: $reviewing) {
            if let url = reviewURL { VideoPlayer(player: AVPlayer(url: url)).ignoresSafeArea() }
        }
    }

    private var cameraScreen: some View {
        GeometryReader { geometry in
            ZStack {
                CameraPreview(session: model.camera.session)
                    .ignoresSafeArea()
                TimerCameraGuide(session: model.camera.session, input: model.timerInput)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                Color.clear.contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 0)
                        .onChanged { _ in
                            guard model.stage == .ready, !model.timerInput.enabled else { return }
                            if holdStarted == nil {
                                let start = Date()
                                holdStarted = start
                                Task {
                                    try? await Task.sleep(nanoseconds: 500_000_000)
                                    if holdStarted == start && model.stage == .ready && model.orientationValid
                                        && !model.timerInput.enabled { armed = true }
                                }
                            }
                        }
                        .onEnded { _ in
                            holdStarted = nil
                            if model.stage == .recording {
                                Task { await model.stop() }
                            } else if armed {
                                armed = false
                                Task { await model.start() }
                            }
                        })
                VStack {
                    HStack {
                        Button { details = true } label: { Image(systemName: "info.circle").font(.title2) }
                            .accessibilityIdentifier("timer.details")
                            .disabled(model.stage == .arming || model.stage == .starting || model.stage == .recording)
                        Spacer()
                        VStack(spacing: 2) {
                            Text("CubeVision \(Bundle.main.releaseVersionNumber ?? "?")").font(.caption.bold())
                            Text("b\(Bundle.main.buildVersionNumber ?? "?") · \(Bundle.main.sourceCommit ?? "local") · TableHands")
                                .font(.system(size: 9, design: .monospaced))
                        }
                        Spacer()
                        Button { Task { await model.flipCamera() } } label: { Image(systemName: "arrow.triangle.2.circlepath.camera").font(.title2) }
                            .disabled(model.stage != .ready)
                    }.padding()
                    if !model.scrambleFacelets.isEmpty && model.stage != .recording {
                        CubeNet(facelets: model.scrambleFacelets)
                            .frame(width: 210, height: min(145, geometry.size.height * 0.19))
                            .padding(8).background(.black.opacity(0.75), in: RoundedRectangle(cornerRadius: 12))
                    }
                    if model.stage == .ready || model.stage == .arming {
                        Text(model.scramble)
                            .font(.headline.monospaced()).multilineTextAlignment(.center)
                            .padding().background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: 12))
                            .padding(.horizontal)
                        Text("\(colors.first { $0.0 == model.top }?.1 ?? model.top) on top · \(colors.first { $0.0 == model.front }?.1 ?? model.front) facing the camera")
                            .font(.caption).padding(4).background(.black.opacity(0.7))
                        TimerInputStatus(input: model.timerInput, manualArmed: armed)
                        if model.stage == .arming {
                            Button("Cancel arming") { model.timerInput.reset() }.buttonStyle(.bordered)
                        }
                    } else if model.stage == .recording {
                        Spacer()
                        Text(String(format: "%.2f", model.solveClockMs / 1000))
                            .font(.system(size: 72, weight: .bold, design: .rounded).monospacedDigit())
                            .shadow(radius: 4)
                        TimerInputStatus(input: model.timerInput, manualArmed: false, running: true)
                    } else if model.stage == .failed {
                        Button("Retry setup") { Task { await model.load() } }.buttonStyle(.borderedProminent)
                    } else {
                        ProgressView(model.stage == .switchingCamera ? "Switching camera…" : "Preparing…")
                    }
                    if let notice = model.notice {
                        Text(notice).font(.caption).padding(8).background(.black.opacity(0.8))
                    }
                    Spacer()
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
        }
    }

    private var resultScreen: some View {
        ScrollView {
            VStack(spacing: 20) {
                Text("CubeVision \(Bundle.main.releaseVersionNumber ?? "?") · b\(Bundle.main.buildVersionNumber ?? "?") · \(Bundle.main.sourceCommit ?? "local")")
                    .font(.caption.monospaced())
                Spacer(minLength: 60)
                Text(String(format: "%.2f", model.solveClockMs / 1000))
                    .font(.system(size: 72, weight: .bold, design: .rounded).monospacedDigit())
                if model.stage == .finishing {
                    ReconstructionStatus(progress: model.progress, started: model.processingStarted)
                    Button("Cancel reconstruction") { model.cancelReconstruction() }.buttonStyle(.bordered)
                } else if let notice = model.notice {
                    Text(notice).font(.callout)
                } else if let solve = model.saved, solve.videoName == model.capture?.videoName {
                    Button("View reconstruction") { reconstruction = true }.buttonStyle(.borderedProminent)
                    phases(solve.report)
                }
                if let video = model.captureVideo { ShareLink("Save / share original video", item: video).buttonStyle(.bordered) }
                Button("Next solve") { Task { await model.nextSolve() } }
                .buttonStyle(.borderedProminent).disabled(model.stage != .ready)
                Button("Details & recovery") { details = true }
            }.padding()
        }
    }

    private func phases(_ report: SolveReport) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(report.phases.enumerated()), id: \.offset) { index, phase in
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(phase.label)  \(phase.durationMs / 1000, specifier: "%.2f")s · \(phase.moveCount) moves")
                        .font(.caption.bold())
                    Text(phase.algorithm).font(.callout.monospaced()).textSelection(.enabled)
                }.foregroundStyle(phaseColor(phase.label))
            }
            Text("Coach").font(.headline)
            if report.tips.isEmpty { Text("No clear improvement flagged for this solve.").font(.caption) }
            ForEach(Array(report.tips.enumerated()), id: \.offset) { _, tip in
                Text(tip.title).bold()
                Text(tip.detail).font(.caption)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var detailsScreen: some View {
        NavigationStack {
            Form {
                Section("Setup") {
                    Text("v\(Bundle.main.releaseVersionNumber ?? "?") (\(Bundle.main.buildVersionNumber ?? "?")) · \(Bundle.main.sourceCommit ?? "local")")
                    Text("Keep the cube in the lower camera region. Start with the scrambled cube and hold the solved finish visible briefly.")
                    Picker("Top face", selection: $model.top) {
                        ForEach(colors, id: \.0) { Text($0.1).tag($0.0) }
                    }.disabled(model.stage != .ready)
                    Picker("Face toward camera", selection: $model.front) {
                        ForEach(colors, id: \.0) { Text($0.1).tag($0.0) }
                    }.disabled(model.stage != .ready)
                    if !model.orientationValid { Text("Choose adjacent faces.").foregroundStyle(.red) }
                    Button("New scramble") { Task { await model.nextScramble() } }.disabled(model.stage != .ready)
                    DisclosureGroup("Engine details") { Text(model.backend).font(.caption.monospaced()).textSelection(.enabled) }
                    if let error = model.fullError {
                        DisclosureGroup("Full error report") { Text(error).font(.caption.monospaced()).textSelection(.enabled) }
                    }
                }
                TimerInputSettings(input: model.timerInput, disabled: model.stage != .ready && model.stage != .failed)
                if let capture = model.capture {
                    Section("Latest capture") {
                        Text(capture.scramble).font(.caption.monospaced())
                        if let video = model.captureVideo {
                            Button("Play original clip") { reviewURL = video; details = false; reviewing = true }
                            ShareLink("Share original clip", item: video)
                        }
                        if let report = model.captureReport { ShareLink("Share local diagnostic report", item: report) }
                        if let error = capture.error {
                            DisclosureGroup("Full error report") { Text(error).font(.caption.monospaced()).textSelection(.enabled) }
                            Button("Retry reconstruction") { details = false; model.showingResult = true; Task { await model.retry(thorough: false) } }
                                .disabled(model.stage != .ready || !model.orientationValid)
                            if model.canRetryThorough {
                                Button("Thorough local retry") { details = false; model.showingResult = true; Task { await model.retry(thorough: true) } }
                                    .disabled(model.stage != .ready || !model.orientationValid)
                            }
                        }
                    }
                }
                if let solve = model.saved {
                    Section("Latest solve") {
                        Text("\(solve.report.totalMs / 1000, specifier: "%.2f") s · \(solve.report.moves.count) moves")
                        Button("View reconstruction") { details = false; reconstruction = true }
                        phases(solve.report)
                    }
                }
            }
            .navigationTitle("Details")
            .toolbar { Button("Done") { details = false } }
        }
    }
}

private struct TimerInputStatus: View {
    @ObservedObject var input: TimerInputCoordinator
    let manualArmed: Bool
    var running = false

    var body: some View {
        Text(input.enabled ? input.status : (running ? "Tap to stop" : (manualArmed ? "Release to start" : "Hold to start")))
            .font(.headline)
            .foregroundStyle((input.enabled ? input.phase == .armed : manualArmed) ? .green : .white)
            .multilineTextAlignment(.center)
            .padding(8).background(.black.opacity(0.65), in: RoundedRectangle(cornerRadius: 12))
            .accessibilityIdentifier("timer.inputStatus")
    }
}

private struct TimerInputSettings: View {
    @ObservedObject var input: TimerInputCoordinator
    let disabled: Bool

    var body: some View {
        Section("Hands-free timer · experimental") {
            Toggle("Table hands", isOn: Binding(get: { input.enabled }, set: { input.setEnabled($0) }))
                .accessibilityIdentifier("timer.tableHandsToggle")
            Text("Both open hands still for 0.5 seconds readies the timer. Lift both to start; return both open hands to stop. Tap the screen for a manual stop.")
                .font(.caption)
            Text("Keep both zones and the cube visible. This estimates a visual gesture, not physical table contact; camera frame rate limits timing accuracy.")
                .font(.caption).foregroundStyle(.secondary)
            if input.enabled {
                VStack(alignment: .leading) {
                    Text("Zone height")
                    Slider(value: Binding(get: { input.zoneCenter },
                                          set: { input.setLayout(center: $0, width: input.zoneWidth) }),
                           in: 0.58...0.86)
                        .accessibilityIdentifier("timer.zoneHeight")
                    Text("Zone width")
                    Slider(value: Binding(get: { input.zoneWidth },
                                          set: { input.setLayout(center: input.zoneCenter, width: $0) }),
                           in: 0.18...0.36)
                        .accessibilityIdentifier("timer.zoneWidth")
                }
            }
        }.disabled(disabled)
    }
}

private struct TimerCameraGuide: View {
    let session: AVCaptureSession
    @ObservedObject var input: TimerInputCoordinator

    var body: some View {
        CameraGuide(session: session, handConfiguration: input.enabled ? input.configuration : nil,
                    leftReady: input.leftReady, rightReady: input.rightReady)
    }
}

private func phaseColor(_ label: String) -> Color {
    if label == "Cross" { return .white }
    if ["OLL", "EOLL", "OCLL"].contains(label) { return .yellow }
    if label.contains("PLL") || label == "AUF" { return .red }
    return .blue
}

private struct CubeNet: View {
    let facelets: String
    private let layout = [[-1, 0, -1, -1], [4, 2, 1, 5], [-1, 3, -1, -1]]
    private let colors: [Character: Color] = ["U": .white, "R": .red, "F": .green,
                                              "D": .yellow, "L": .orange, "B": .blue]
    var body: some View {
        GeometryReader { geometry in
            let cell = min(geometry.size.width / 13, geometry.size.height / 10)
            let letters = Array(facelets)
            VStack(spacing: cell / 3) {
                ForEach(0..<3, id: \.self) { row in
                    HStack(spacing: cell / 3) {
                        ForEach(0..<4, id: \.self) { column in
                            let face = layout[row][column]
                            VStack(spacing: 1) {
                                ForEach(0..<3, id: \.self) { r in
                                    HStack(spacing: 1) {
                                        ForEach(0..<3, id: \.self) { c in
                                            let index = max(0, face) * 9 + r * 3 + c
                                            Rectangle()
                                                .fill(face < 0 || letters.count != 54 ? .clear : colors[letters[index]] ?? .gray)
                                                .frame(width: cell, height: cell)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .accessibilityLabel("Scrambled cube net")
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

    private var stageIndex: Int {
        switch progress {
        case .savingVideo: 0
        case .checkingCapture, .findingFrames, .readingVideo: 1
        case .searchingLive, .searchingReplay, .thoroughSearch: 2
        case .savingResult: 3
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.headline)
            HStack(spacing: 4) {
                ForEach(0..<4) { step in
                    Capsule().fill(step <= stageIndex ? Color.blue : Color.gray.opacity(0.3)).frame(height: 4)
                }
            }.accessibilityLabel("Reconstruction stage \(stageIndex + 1) of 4")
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

private struct CameraGuide: UIViewRepresentable {
    let session: AVCaptureSession
    var handConfiguration: TableHandsConfiguration?
    var leftReady = false
    var rightReady = false

    final class Surface: UIView {
        var session: AVCaptureSession?
        var handConfiguration: TableHandsConfiguration?
        var leftReady = false
        var rightReady = false
        override func draw(_ rect: CGRect) {
            guard let device = (session?.inputs.first as? AVCaptureDeviceInput)?.device,
                  let context = UIGraphicsGetCurrentContext() else { return }
            let dimensions = CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription)
            let sourceWidth = CGFloat(min(dimensions.width, dimensions.height))
            let sourceHeight = CGFloat(max(dimensions.width, dimensions.height))
            guard sourceWidth > 0, sourceHeight > 0 else { return }
            let scale = max(bounds.width / sourceWidth, bounds.height / sourceHeight)
            let width = sourceWidth * scale
            let height = sourceHeight * scale
            let x = (bounds.width - width) / 2
            let y = (bounds.height - height) / 2
            let region = CGRect(x: x, y: y + height / 2, width: width, height: height / 2)
            context.setFillColor(UIColor.black.withAlphaComponent(0.48).cgColor)
            context.fill(CGRect(x: 0, y: 0, width: bounds.width, height: max(0, region.minY)))
            context.setStrokeColor(UIColor.yellow.cgColor)
            context.setLineWidth(3)
            context.stroke(region.insetBy(dx: 1.5, dy: 1.5))
            if let config = handConfiguration {
                for (zone, ready, label) in [(config.leftZone, leftReady, "L hand"), (config.rightZone, rightReady, "R hand")] {
                    let box = CGRect(x: x + CGFloat(zone.x) * width, y: y + CGFloat(zone.y) * height,
                                     width: CGFloat(zone.width) * width, height: CGFloat(zone.height) * height)
                    let color: UIColor = ready ? .systemGreen : .systemCyan
                    context.setFillColor(color.withAlphaComponent(0.16).cgColor)
                    context.fill(box)
                    context.setStrokeColor(color.cgColor)
                    context.stroke(box.insetBy(dx: 2, dy: 2))
                    (label as NSString).draw(at: CGPoint(x: box.minX + 8, y: box.minY + 8),
                        withAttributes: [.foregroundColor: color, .font: UIFont.boldSystemFont(ofSize: 15)])
                }
            }
        }
    }
    func makeUIView(context: Context) -> Surface {
        let view = Surface()
        view.backgroundColor = .clear
        view.isOpaque = false
        view.contentMode = .redraw
        view.session = session
        view.handConfiguration = handConfiguration
        view.leftReady = leftReady
        view.rightReady = rightReady
        return view
    }
    func updateUIView(_ view: Surface, context: Context) {
        view.session = session
        view.handConfiguration = handConfiguration
        view.leftReady = leftReady
        view.rightReady = rightReady
        view.setNeedsDisplay()
    }
}

private struct ReconstructionView: View {
    let report: SolveReport
    @Environment(\.dismiss) private var dismiss
    @State private var index = 0
    @State private var playing = false
    @State private var speed = 1.0
    @State private var position = 0.0

    private var validStates: [String]? {
        guard let states = report.states, states.count == report.moves.count + 1,
              states.allSatisfy({ $0.count == 54 }) else { return nil }
        return states
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    if let states = validStates {
                        CubeScene(facelets: states[index]).frame(height: 300)
                        Text(index == 0 ? "Start" : report.moves[index - 1].move)
                            .font(.largeTitle.bold()).foregroundStyle(.blue)
                        Text("\(index) / \(report.moves.count) · \(position / 1000, specifier: "%.2f") s")
                            .font(.caption.monospacedDigit())
                        TPSGraph(report: report).frame(height: 55)
                        Slider(value: Binding(get: { position }, set: { value in
                            position = value
                            index = report.moves.prefix { $0.endMs <= value }.count
                        }), in: 0...max(1, report.totalMs))
                        HStack(spacing: 30) {
                            Button { step(-1) } label: { Image(systemName: "backward.end.fill") }
                            Button { playing.toggle() } label: { Image(systemName: playing ? "pause.fill" : "play.fill") }
                            Button { step(1) } label: { Image(systemName: "forward.end.fill") }
                        }.buttonStyle(.bordered)
                        Picker("Speed", selection: $speed) {
                            ForEach([0.25, 0.5, 1.0, 2.0], id: \.self) { value in
                                Text("\(value, specifier: "%g")×").tag(value)
                            }
                        }.pickerStyle(.segmented)
                    } else {
                        Text("Cube state history is unavailable for this solve.")
                    }
                    ForEach(Array(report.phases.enumerated()), id: \.offset) { phaseIndex, phase in
                        VStack(alignment: .leading) {
                            Text("\(phase.label) · \(phase.moveCount) moves · \(phase.durationMs / 1000, specifier: "%.2f") s").font(.caption.bold())
                            Text(phase.algorithm).font(.body.monospaced()).textSelection(.enabled)
                        }.foregroundStyle(phaseColor(phase.label)).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Text(report.moves.enumerated().map { "\($0.offset + 1). \($0.element.move) \(String(format: "%.2f", $0.element.endMs / 1000))s" }.joined(separator: " · "))
                        .font(.caption.monospaced()).textSelection(.enabled)
                }.padding()
            }
            .navigationTitle("Reconstruction")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            .task {
                var previous = ProcessInfo.processInfo.systemUptime
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 50_000_000)
                    let now = ProcessInfo.processInfo.systemUptime
                    if playing {
                        position = min(report.totalMs, position + (now - previous) * 1000 * speed)
                        index = report.moves.prefix { $0.endMs <= position }.count
                        if position >= report.totalMs { playing = false }
                    }
                    previous = now
                }
            }
        }.preferredColorScheme(.dark)
    }

    private func step(_ delta: Int) {
        playing = false
        index = min(report.moves.count, max(0, index + delta))
        position = index == 0 ? 0 : max(0, report.moves[index - 1].endMs)
    }
}

private struct TPSGraph: View {
    let report: SolveReport
    private var bins: [Int] {
        var result = [Int](repeating: 0, count: max(1, Int(ceil(report.totalMs / 1000))))
        for move in report.moves where move.endMs >= 0 && !["x", "y", "z"].contains(String(move.move.prefix(1))) {
            result[min(result.count - 1, Int(move.endMs / 1000))] += 1
        }
        return result
    }
    var body: some View {
        let values = bins
        Canvas { context, size in
            let duration = max(1, report.totalMs)
            var elapsed = 0.0
            for phase in report.phases {
                let x = size.width * elapsed / duration
                let width = size.width * phase.durationMs / duration
                context.fill(Path(CGRect(x: x, y: 0, width: width, height: size.height)),
                    with: .color(phaseColor(phase.label).opacity(0.25)))
                elapsed += phase.durationMs
            }
            let peak = Double(max(1, values.max() ?? 1))
            var path = Path()
            for (index, value) in values.enumerated() {
                let point = CGPoint(x: size.width * (Double(index) + 0.5) / Double(values.count),
                                    y: size.height * (1 - Double(value) / peak))
                if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
            }
            context.stroke(path, with: .color(.white), lineWidth: 1.5)
        }
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .accessibilityLabel("Moves per second, colored by CFOP stage")
    }
}

private struct CubeScene: UIViewRepresentable {
    let facelets: String
    final class Coordinator {
        var facelets = ""
        var materials: [SCNMaterial] = []
    }
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> SCNView {
        let view = SCNView()
        view.backgroundColor = .black
        view.allowsCameraControl = true
        view.autoenablesDefaultLighting = true
        let scene = SCNScene()
        let camera = SCNNode()
        camera.camera = SCNCamera()
        camera.position = SCNVector3(5, 4, 6)
        camera.look(at: SCNVector3Zero)
        scene.rootNode.addChildNode(camera)
        let cube = SCNNode()
        let body = SCNBox(width: 3, height: 3, length: 3, chamferRadius: 0.04)
        body.firstMaterial?.diffuse.contents = UIColor(white: 0.05, alpha: 1)
        cube.addChildNode(SCNNode(geometry: body))
        for face in 0..<6 {
            for row in 0..<3 {
                for column in 0..<3 {
                    let a = Float(column - 1), b = Float(1 - row)
                    let tile = SCNPlane(width: 0.88, height: 0.88)
                    let material = SCNMaterial()
                    material.lightingModel = .constant
                    tile.materials = [material]
                    context.coordinator.materials.append(material)
                    let node = SCNNode(geometry: tile)
                    switch face {
                    case 0: node.position = SCNVector3(a, 1.51, -b); node.eulerAngles.x = -.pi / 2
                    case 1: node.position = SCNVector3(1.51, b, -a); node.eulerAngles.y = .pi / 2
                    case 2: node.position = SCNVector3(a, b, 1.51)
                    case 3: node.position = SCNVector3(a, -1.51, b); node.eulerAngles.x = .pi / 2
                    case 4: node.position = SCNVector3(-1.51, b, a); node.eulerAngles.y = -.pi / 2
                    default: node.position = SCNVector3(-a, b, -1.51); node.eulerAngles.y = .pi
                    }
                    cube.addChildNode(node)
                }
            }
        }
        scene.rootNode.addChildNode(cube)
        view.scene = scene
        view.pointOfView = camera
        return view
    }

    func updateUIView(_ view: SCNView, context: Context) {
        guard context.coordinator.facelets != facelets, facelets.count == 54 else { return }
        let palette: [Character: UIColor] = ["U": .white, "R": .systemRed, "F": .systemGreen,
                                           "D": .systemYellow, "L": .systemOrange, "B": .systemBlue]
        for (material, facelet) in zip(context.coordinator.materials, facelets) {
            material.diffuse.contents = palette[facelet] ?? .gray
        }
        context.coordinator.facelets = facelets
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
        surface.preview.videoGravity = .resizeAspectFill
        surface.preview.session = session
        return surface
    }
    func updateUIView(_ surface: Surface, context: Context) {
        if let connection = surface.preview.connection { SolveCamera.orientPortrait(connection) }
    }
}
