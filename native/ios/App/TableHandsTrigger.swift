import Foundation

/// Coordinates in the full, unmirrored portrait image, with a top-left origin.
struct HandPoint: Sendable, Equatable {
    var x: Double
    var y: Double
}

struct HandZone: Sendable, Equatable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double

    func contains(_ point: HandPoint) -> Bool {
        width > 0 && height > 0 && point.x >= x && point.x <= x + width
            && point.y >= y && point.y <= y + height
    }
}

struct TableHandsConfiguration: Sendable, Equatable {
    var leftZone: HandZone
    var rightZone: HandZone

    static let holdDuration = 0.5
    static let confirmationDuration = 0.1
    static let maximumSampleGap = 0.2
    static let trackingLossGrace = 0.2
    static let stabilityTolerance = 0.035
    static let minimumHandSeparation = 0.08

    init() {
        leftZone = HandZone(x: 0.06, y: 0.64, width: 0.32, height: 0.30)
        rightZone = HandZone(x: 0.62, y: 0.64, width: 0.32, height: 0.30)
    }
}

struct HandObservation: Sendable {
    let position: HandPoint
    let isOpen: Bool
}

struct TableHandsFrame: Sendable {
    /// Absolute camera presentation timestamp, in seconds (not wall-clock time).
    let timestamp: Double
    let hands: [HandObservation]
    let error: String?
}

enum TableHandsEvent: Equatable, Sendable {
    case armed
    case disarmed
    case start(Double)
    case stop(Double)
}

/// A visual gesture timer, not a detector of physical contact with the table.
struct TableHandsTrigger {
    enum Phase: Equatable {
        case waiting, settling, armed, running, stopped
    }

    private(set) var phase: Phase = .waiting
    private let configuration: TableHandsConfiguration
    private var lastTimestamp: Double?
    private var lossSince: Double?
    private var holdSince: Double?
    private var leftAnchor: HandPoint?
    private var rightAnchor: HandPoint?
    private var leftExit: Double?
    private var rightExit: Double?
    // Keep release history across short tracking losses, but never their timestamps.
    private var leftHasExited = false
    private var rightHasExited = false
    private var leftArrival: Double?
    private var rightArrival: Double?

    init(configuration: TableHandsConfiguration = .init()) {
        self.configuration = configuration
    }

    mutating func reset() {
        self = TableHandsTrigger(configuration: configuration)
    }

    mutating func consume(_ frame: TableHandsFrame) -> [TableHandsEvent] {
        let time = frame.timestamp
        guard time.isFinite, lastTimestamp.map({ time > $0 }) ?? true else { return [] }
        let gap = lastTimestamp.map { time - $0 > TableHandsConfiguration.maximumSampleGap + 1e-9 } ?? false
        lastTimestamp = time
        guard phase != .stopped else { return [] }

        if gap {
            clearCandidates()
            lossSince = nil
            if phase == .armed {
                phase = .waiting
                return [.disarmed]
            }
            if phase == .settling { phase = .waiting }
        }

        guard frame.error == nil, frame.hands.count == 2 else { return missing(at: time) }
        let first = frame.hands[0], second = frame.hands[1]
        guard valid(first.position), valid(second.position),
              abs(first.position.x - second.position.x) >= TableHandsConfiguration.minimumHandSeparation
        else { return missing(at: time) }
        let left = first.position.x < second.position.x ? first : second
        let right = first.position.x < second.position.x ? second : first
        // A sparse sequence of missing frames must not hide a prolonged loss.
        if phase == .armed, let lossSince,
           time - lossSince + 1e-9 >= TableHandsConfiguration.trackingLossGrace {
            clearCandidates()
            self.lossSince = nil
            phase = .waiting
            return [.disarmed]
        }
        lossSince = nil
        let leftInside = configuration.leftZone.contains(left.position)
        let rightInside = configuration.rightZone.contains(right.position)

        switch phase {
        case .waiting, .settling:
            guard leftInside, rightInside, left.isOpen, right.isOpen else {
                clearCandidates()
                phase = .waiting
                return []
            }
            if phase == .waiting || !stable(left.position, relativeTo: leftAnchor)
                || !stable(right.position, relativeTo: rightAnchor) {
                holdSince = time
                leftAnchor = left.position
                rightAnchor = right.position
                phase = .settling
            }
            if let holdSince, time - holdSince + 1e-9 >= TableHandsConfiguration.holdDuration {
                phase = .armed
                return [.armed]
            }

        case .armed:
            // Returning a hand after beginning a lift cancels the entire gesture.
            if (leftInside && leftHasExited) || (rightInside && rightHasExited) {
                clearCandidates()
                phase = .waiting
                return [.disarmed]
            }
            if !leftInside {
                leftHasExited = true
                if leftExit == nil { leftExit = time }
            }
            if !rightInside {
                rightHasExited = true
                if rightExit == nil { rightExit = time }
            }
            if let leftExit, let rightExit {
                let start = max(leftExit, rightExit)
                if time - start + 1e-9 >= TableHandsConfiguration.confirmationDuration {
                    clearCandidates()
                    phase = .running
                    return [.start(start)]
                }
            }

        case .running:
            Self.updateArrival(hand: left, inside: leftInside, at: time,
                          anchor: &leftAnchor, arrival: &leftArrival)
            Self.updateArrival(hand: right, inside: rightInside, at: time,
                          anchor: &rightAnchor, arrival: &rightArrival)
            if let leftArrival, let rightArrival {
                let stop = max(leftArrival, rightArrival)
                if time - stop + 1e-9 >= TableHandsConfiguration.confirmationDuration {
                    clearCandidates()
                    phase = .stopped
                    return [.stop(stop)]
                }
            }

        case .stopped:
            break
        }
        return []
    }

    private mutating func missing(at time: Double) -> [TableHandsEvent] {
        holdSince = nil
        leftAnchor = nil
        rightAnchor = nil
        leftExit = nil
        rightExit = nil
        leftArrival = nil
        rightArrival = nil
        if phase == .settling { phase = .waiting }
        if phase == .armed {
            if lossSince == nil { lossSince = time }
            if let lossSince, time - lossSince + 1e-9 >= TableHandsConfiguration.trackingLossGrace {
                clearCandidates()
                self.lossSince = nil
                phase = .waiting
                return [.disarmed]
            }
        }
        return []
    }

    private mutating func clearCandidates() {
        holdSince = nil
        leftAnchor = nil
        rightAnchor = nil
        leftExit = nil
        rightExit = nil
        leftHasExited = false
        rightHasExited = false
        leftArrival = nil
        rightArrival = nil
    }

    private func valid(_ point: HandPoint) -> Bool {
        point.x.isFinite && point.y.isFinite && (0...1).contains(point.x) && (0...1).contains(point.y)
    }

    private func stable(_ point: HandPoint, relativeTo anchor: HandPoint?) -> Bool {
        guard let anchor else { return false }
        return hypot(point.x - anchor.x, point.y - anchor.y) <= TableHandsConfiguration.stabilityTolerance
    }

    // Static to avoid overlapping access to the trigger and its inout stored fields.
    private static func updateArrival(hand: HandObservation, inside: Bool, at time: Double,
                                      anchor: inout HandPoint?, arrival: inout Double?) {
        guard inside, hand.isOpen else {
            anchor = nil
            arrival = nil
            return
        }
        if let previous = anchor,
           hypot(hand.position.x - previous.x, hand.position.y - previous.y)
                <= TableHandsConfiguration.stabilityTolerance {
            return
        }
        anchor = hand.position
        arrival = time
    }
}
