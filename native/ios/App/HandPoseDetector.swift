import CoreVideo
import Foundation
import ImageIO
import Vision

/// Full-frame hand-pose inference. This recognizes visual gestures, not table contact.
/// The pixel buffer is retained for one request; no image copy or crop is made.
final class HandPoseDetector: @unchecked Sendable {
    private let deliver: @Sendable (TableHandsFrame) -> Void
    private let queue = DispatchQueue(label: "cubevision.table-hands", qos: .userInitiated)
    private let lock = NSLock()
    private let request: VNDetectHumanHandPoseRequest
    private var enabled = false
    private var generation: UInt64 = 0
    private var inFlight = false
    private var lastAcceptedTimestamp: Double?
    private static let minimumInterval = 1.0 / 20.0
    private static let palmConfidence: Float = 0.5
    private static let fingerConfidence: Float = 0.45
    private static let palmNames: [VNHumanHandPoseObservation.JointName] = [
        .wrist, .indexMCP, .middleMCP, .ringMCP, .littleMCP,
    ]
    private static let fingers: [(VNHumanHandPoseObservation.JointName,
                                  VNHumanHandPoseObservation.JointName,
                                  VNHumanHandPoseObservation.JointName)] = [
        (.indexMCP, .indexPIP, .indexTip),
        (.middleMCP, .middlePIP, .middleTip),
        (.ringMCP, .ringPIP, .ringTip),
        (.littleMCP, .littlePIP, .littleTip),
    ]

    init(deliver: @escaping @Sendable (TableHandsFrame) -> Void) {
        self.deliver = deliver
        request = VNDetectHumanHandPoseRequest()
        request.maximumHandCount = 2
    }

    func setEnabled(_ enabled: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard self.enabled != enabled else { return }
        self.enabled = enabled
        generation &+= 1
        lastAcceptedTimestamp = nil
        // An older request still owns the in-flight slot until it finishes.
    }

    func offer(_ pixels: CVPixelBuffer, at timestamp: Double) {
        // Never wait for inference (or even a contended state lock) on the capture queue.
        guard timestamp.isFinite, lock.try() else { return }
        guard enabled, !inFlight,
              lastAcceptedTimestamp.map({ timestamp - $0 + 1e-9 >= Self.minimumInterval }) ?? true else {
            lock.unlock()
            return
        }
        inFlight = true
        lastAcceptedTimestamp = timestamp
        let requestGeneration = generation
        lock.unlock()

        queue.async { [self, pixels] in
            // Disable may have happened while this block was waiting to execute.
            lock.lock()
            let shouldPerform = enabled && generation == requestGeneration
            if !shouldPerform { inFlight = false }
            lock.unlock()
            guard shouldPerform else { return }

            let frame: TableHandsFrame
            do {
                let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: .up, options: [:])
                try handler.perform([request])
                var hands = try (request.results ?? []).compactMap(Self.hand)
                hands.sort { $0.position.x < $1.position.x }
                frame = TableHandsFrame(timestamp: timestamp, hands: hands, error: nil)
            } catch {
                frame = TableHandsFrame(timestamp: timestamp, hands: [],
                                        error: "Hand tracking failed: \(error.localizedDescription)")
            }

            lock.lock()
            inFlight = false
            let isCurrent = enabled && generation == requestGeneration
            lock.unlock()
            // Consumers receive the original camera timestamp, never inference completion time.
            // Do not invoke client code while holding the state lock.
            if isCurrent { deliver(frame) }
        }
    }

    private static func hand(_ observation: VNHumanHandPoseObservation) throws -> HandObservation? {
        guard observation.confidence >= palmConfidence else { return nil }
        let points = try observation.recognizedPoints(.all)
        var palmX = 0.0
        var palmY = 0.0
        for name in palmNames {
            guard let point = points[name], point.confidence >= palmConfidence,
                  point.location.x.isFinite, point.location.y.isFinite,
                  (0...1).contains(point.location.x), (0...1).contains(point.location.y)
            else { return nil }
            palmX += Double(point.location.x)
            palmY += Double(point.location.y)
        }
        let center = HandPoint(x: palmX / Double(palmNames.count),
                               y: 1 - palmY / Double(palmNames.count))
        let posture = fingerPosture(points)
        return HandObservation(position: center, isOpen: posture.open, isGripping: posture.gripping)
    }

    private static func fingerPosture(
        _ points: [VNHumanHandPoseObservation.JointName: VNRecognizedPoint]
    ) -> (open: Bool, gripping: Bool) {
        guard let wrist = points[.wrist] else { return (false, false) }
        var straight = 0
        var curled = 0
        for (baseName, middleName, tipName) in fingers {
            guard let base = points[baseName], let middle = points[middleName], let tip = points[tipName],
                  min(base.confidence, min(middle.confidence, tip.confidence)) >= fingerConfidence
            else { continue }
            let length = distance(base, middle) + distance(middle, tip)
            guard length > 0 else { continue }
            let extensionRatio = distance(base, tip) / length
            let wristReach = distance(wrist, tip)
            if extensionRatio >= 0.89, wristReach >= 1.4 * distance(wrist, base),
               wristReach >= 1.08 * distance(wrist, middle) {
                straight += 1
            } else if extensionRatio < 0.82 || wristReach < distance(wrist, middle) {
                curled += 1
            }
        }
        return (straight >= 3 && curled == 0, curled >= 2)
    }

    private static func distance(_ a: VNRecognizedPoint, _ b: VNRecognizedPoint) -> Double {
        hypot(Double(a.location.x - b.location.x), Double(a.location.y - b.location.y))
    }
}
