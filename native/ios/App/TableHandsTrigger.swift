import Foundation

/// Coordinates in the full, unmirrored portrait image, with a top-left origin.
struct HandPoint: Sendable, Equatable {
    var x: Double
    var y: Double
}

struct HandObservation: Sendable {
    let position: HandPoint
    let isOpen: Bool
    var isGripping = false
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
    private static let holdDuration = 0.5
    private static let confirmationDuration = 0.1
    private static let maximumSampleGap = 0.2
    private static let trackingLossGrace = 0.2
    private static let stabilityTolerance = 0.035
    private static let minimumHandSeparation = 0.045
    private static let liftDistance = 0.055
    private static let returnTolerance = 0.085

    private var leftRest: HandPoint?
    private var rightRest: HandPoint?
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

    mutating func reset() {
        self = TableHandsTrigger()
    }

    mutating func consume(_ frame: TableHandsFrame) -> [TableHandsEvent] {
        let time = frame.timestamp
        guard time.isFinite, lastTimestamp.map({ time > $0 }) ?? true else { return [] }
        let gap = lastTimestamp.map { time - $0 > Self.maximumSampleGap + 1e-9 } ?? false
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
              abs(first.position.x - second.position.x) >= Self.minimumHandSeparation
        else { return missing(at: time) }
        let left = first.position.x < second.position.x ? first : second
        let right = first.position.x < second.position.x ? second : first
        // A sparse sequence of missing frames must not hide a prolonged loss.
        if phase == .armed, let lossSince,
           time - lossSince + 1e-9 >= Self.trackingLossGrace {
            clearCandidates()
            self.lossSince = nil
            phase = .waiting
            return [.disarmed]
        }
        lossSince = nil

        switch phase {
        case .waiting, .settling:
            guard left.isOpen, right.isOpen else {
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
            if let holdSince, time - holdSince + 1e-9 >= Self.holdDuration {
                leftRest = left.position
                rightRest = right.position
                phase = .armed
                return [.armed]
            }

        case .armed:
            let leftLifted = Self.isLifted(left, from: leftRest)
            let rightLifted = Self.isLifted(right, from: rightRest)
            // A confirmed return during a staggered release cancels the start.
            if (!leftLifted && left.isOpen && leftHasExited) ||
                (!rightLifted && right.isOpen && rightHasExited) {
                clearCandidates()
                phase = .waiting
                return [.disarmed]
            }
            if leftLifted {
                leftHasExited = true
                if leftExit == nil { leftExit = time }
            } else {
                leftExit = nil
            }
            if rightLifted {
                rightHasExited = true
                if rightExit == nil { rightExit = time }
            } else {
                rightExit = nil
            }
            if let leftExit, let rightExit {
                let start = max(leftExit, rightExit)
                if time - start + 1e-9 >= Self.confirmationDuration {
                    clearCandidates()
                    phase = .running
                    return [.start(start)]
                }
            }

        case .running:
            Self.updateArrival(hand: left, rest: leftRest, at: time,
                          anchor: &leftAnchor, arrival: &leftArrival)
            Self.updateArrival(hand: right, rest: rightRest, at: time,
                          anchor: &rightAnchor, arrival: &rightArrival)
            if let leftArrival, let rightArrival {
                let stop = max(leftArrival, rightArrival)
                if time - stop + 1e-9 >= Self.confirmationDuration {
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
            if let lossSince, time - lossSince + 1e-9 >= Self.trackingLossGrace {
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
        return hypot(point.x - anchor.x, point.y - anchor.y) <= Self.stabilityTolerance
    }

    private static func isLifted(_ hand: HandObservation, from rest: HandPoint?) -> Bool {
        guard let rest else { return false }
        if rest.y - hand.position.y >= liftDistance { return true }
        return hand.isGripping &&
            hypot(hand.position.x - rest.x, hand.position.y - rest.y) >= stabilityTolerance
    }

    // Static to avoid overlapping access to the trigger and its inout stored fields.
    private static func updateArrival(hand: HandObservation, rest: HandPoint?, at time: Double,
                                      anchor: inout HandPoint?, arrival: inout Double?) {
        guard let rest, hand.isOpen, hand.position.y >= rest.y - returnTolerance else {
            anchor = nil
            arrival = nil
            return
        }
        if let previous = anchor,
           hypot(hand.position.x - previous.x, hand.position.y - previous.y)
                <= Self.stabilityTolerance {
            return
        }
        anchor = hand.position
        arrival = time
    }
}
