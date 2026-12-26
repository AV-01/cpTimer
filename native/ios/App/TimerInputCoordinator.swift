import AVFoundation
import Combine
import Foundation

/// Selects the optional camera input. It never owns a movie, solve or decoder.
@MainActor
final class TimerInputCoordinator: ObservableObject {
    @Published private(set) var enabled: Bool
    @Published private(set) var configuration: TableHandsConfiguration
    @Published private(set) var phase = TableHandsTrigger.Phase.waiting
    @Published private(set) var leftReady = false
    @Published private(set) var rightReady = false
    @Published private(set) var status = "Place open hands in both table zones"
    @Published private(set) var zoneCenter: Double
    @Published private(set) var zoneWidth: Double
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
        let center = defaults.object(forKey: "tableHands.zoneCenter") as? Double ?? 0.78
        let width = defaults.object(forKey: "tableHands.zoneWidth") as? Double ?? 0.28
        zoneCenter = min(0.86, max(0.58, center))
        zoneWidth = min(0.36, max(0.18, width))
        let configuration = Self.layout(center: zoneCenter, width: zoneWidth)
        self.configuration = configuration
        trigger = TableHandsTrigger(configuration: configuration)
    }

    func setEnabled(_ value: Bool) {
        guard enabled != value else { return }
        enabled = value
        defaults.set(value, forKey: "tableHands.enabled")
        reset()
        updateDetector()
    }

    func setLayout(center: Double, width: Double) {
        zoneCenter = min(0.86, max(0.58, center))
        zoneWidth = min(0.36, max(0.18, width))
        defaults.set(zoneCenter, forKey: "tableHands.zoneCenter")
        defaults.set(zoneWidth, forKey: "tableHands.zoneWidth")
        configuration = Self.layout(center: zoneCenter, width: zoneWidth)
        reset()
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
        trigger = TableHandsTrigger(configuration: configuration)
        phase = .waiting
        leftReady = false
        rightReady = false
        status = "Place open hands in both table zones"
        camera.setFrameObserver(nil)
        detector?.setEnabled(false)
        detector = nil
        detecting = false
        updateDetector()
        onEvent?(.disarmed, generation)
    }

    private static func layout(center: Double, width: Double) -> TableHandsConfiguration {
        var config = TableHandsConfiguration()
        config.leftZone = HandZone(x: 0.03, y: center - 0.10, width: width, height: 0.20)
        config.rightZone = HandZone(x: 0.97 - width, y: center - 0.10, width: width, height: 0.20)
        return config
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
        let ordered = frame.hands.sorted { $0.position.x < $1.position.x }
        leftReady = ordered.count == 2 && ordered[0].isOpen && configuration.leftZone.contains(ordered[0].position)
        rightReady = ordered.count == 2 && ordered[1].isOpen && configuration.rightZone.contains(ordered[1].position)
        if let error = frame.error {
            status = "Hand tracking: \(error). Tap the screen to stop if running."
        } else if ordered.count != 2 {
            status = "Keep both hands visible — tracking loss does not start or stop"
        } else {
            switch phase {
            case .waiting: status = "Place open hands in both table zones"
            case .settling: status = "Keep both hands still…"
            case .armed: status = "Ready — lift both hands to start"
            case .running: status = "Return both open hands to the zones to stop · tap also stops"
            case .stopped: status = "Stopped"
            }
        }
        for event in events { onEvent?(event, generation) }
    }
}
