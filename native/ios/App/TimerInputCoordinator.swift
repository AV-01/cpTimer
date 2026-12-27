import AVFoundation
import Combine
import Foundation

/// Selects the optional camera input. It never owns a movie, solve or decoder.
@MainActor
final class TimerInputCoordinator: ObservableObject {
    @Published private(set) var enabled: Bool
    @Published private(set) var phase = TableHandsTrigger.Phase.waiting
    @Published private(set) var status = "Rest both hands flat"
    private(set) var generation = 0
    var onEvent: ((TableHandsEvent, Int) -> Void)?

    private let camera: SolveCamera
    private let defaults: UserDefaults
    private var available = false
    private var detecting = false
    private var trigger: TableHandsTrigger
    private var detector: HandPoseDetector?

    init(camera: SolveCamera, defaults: UserDefaults = .standard) {
        self.camera = camera
        self.defaults = defaults
        enabled = defaults.bool(forKey: "tableHands.enabled")
        trigger = TableHandsTrigger()
    }

    func setEnabled(_ value: Bool) {
        guard enabled != value else { return }
        enabled = value
        defaults.set(value, forKey: "tableHands.enabled")
        reset()
        updateDetector()
    }

    func setAvailable(_ value: Bool) {
        guard available != value else { return }
        available = value
        if !value { reset() }
        updateDetector()
    }

    /// Invalidates queued recognition events across settings, sheets and captures.
    func reset() {
        generation += 1
        trigger = TableHandsTrigger()
        phase = .waiting
        status = "Rest both hands flat"
        camera.setFrameObserver(nil)
        detector?.setEnabled(false)
        detector = nil
        detecting = false
        updateDetector()
        onEvent?(.disarmed, generation)
    }

    private func updateDetector() {
        let shouldDetect = enabled && available
        guard detecting != shouldDetect else { return }
        detecting = shouldDetect
        if shouldDetect {
            let expected = generation
            let detector = HandPoseDetector { [weak self] frame in
                Task { @MainActor [weak self] in
                    guard let self, self.generation == expected else { return }
                    self.consume(frame)
                }
            }
            self.detector = detector
            detector.setEnabled(true)
            camera.setFrameObserver { pixels, timestamp in detector.offer(pixels, at: timestamp) }
        } else {
            camera.setFrameObserver(nil)
            detector?.setEnabled(false)
            detector = nil
        }
    }

    private func consume(_ frame: TableHandsFrame) {
        guard detecting else { return }
        let events = trigger.consume(frame)
        phase = trigger.phase
        if let error = frame.error {
            status = "Hand tracking: \(error). Tap the screen to stop if running."
        } else if frame.hands.count != 2 {
            status = "Keep both hands visible — tracking loss does not start or stop"
        } else {
            switch phase {
            case .waiting: status = "Rest both hands flat"
            case .settling: status = "Keep both hands still…"
            case .armed: status = "Ready — lift both hands to start"
            case .running: status = "Rest both hands flat to stop · tap also stops"
            case .stopped: status = "Stopped"
            }
        }
        for event in events { onEvent?(event, generation) }
    }
}
