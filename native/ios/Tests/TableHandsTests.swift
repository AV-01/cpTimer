import Foundation
import XCTest
@testable import CubeVision

final class TableHandsTests: XCTestCase {
    private let leftRest = HandPoint(x: 0.20, y: 0.80)
    private let rightRest = HandPoint(x: 0.80, y: 0.80)
    private let leftLift = HandPoint(x: 0.20, y: 0.35)
    private let rightLift = HandPoint(x: 0.80, y: 0.35)

    private func frame(_ time: Double, left: HandPoint? = nil, right: HandPoint? = nil,
                       open: Bool = true, reversed: Bool = false) -> TableHandsFrame {
        let hands = [HandObservation(position: left ?? leftRest, isOpen: open),
                     HandObservation(position: right ?? rightRest, isOpen: open)]
        return TableHandsFrame(timestamp: time, hands: reversed ? Array(hands.reversed()) : hands, error: nil)
    }

    private func unknown(_ time: Double, error: String? = nil) -> TableHandsFrame {
        TableHandsFrame(timestamp: time, hands: [], error: error)
    }

    private func lifted(_ time: Double) -> TableHandsFrame {
        frame(time, left: leftLift, right: rightLift, open: false)
    }

    private func arm(_ trigger: inout TableHandsTrigger, start: Double = 0,
                     file: StaticString = #filePath, line: UInt = #line) {
        for index in 0..<10 {
            XCTAssertEqual(trigger.consume(frame(start + Double(index) * 0.05)), [], file: file, line: line)
        }
        XCTAssertEqual(trigger.consume(frame(start + 0.5)), [.armed], file: file, line: line)
        XCTAssertEqual(trigger.phase, .armed, file: file, line: line)
    }

    private func run(_ trigger: inout TableHandsTrigger,
                     file: StaticString = #filePath, line: UInt = #line) {
        arm(&trigger, file: file, line: line)
        XCTAssertEqual(trigger.consume(lifted(0.55)), [], file: file, line: line)
        XCTAssertEqual(trigger.consume(lifted(0.60)), [], file: file, line: line)
        XCTAssertEqual(trigger.consume(lifted(0.65)), [.start(0.55)], file: file, line: line)
        XCTAssertEqual(trigger.phase, .running, file: file, line: line)
    }

    func testRestingPoseCanBeAnywhereAndReturnCanShiftSideways() {
        var trigger = TableHandsTrigger()
        let left = HandPoint(x: 0.44, y: 0.46)
        let right = HandPoint(x: 0.68, y: 0.48)
        let liftLeft = HandPoint(x: 0.44, y: 0.35)
        let liftRight = HandPoint(x: 0.68, y: 0.36)
        var events: [TableHandsEvent] = []
        for index in 0...10 {
            events += trigger.consume(frame(Double(index) * 0.05, left: left, right: right))
        }
        XCTAssertEqual(events, [.armed])
        for time in [0.55, 0.60] {
            XCTAssertEqual(trigger.consume(frame(time, left: liftLeft, right: liftRight)), [])
        }
        XCTAssertEqual(trigger.consume(frame(0.65, left: liftLeft, right: liftRight)), [.start(0.55)])
        for time in [0.70, 0.75, 0.80] {
            XCTAssertEqual(trigger.consume(frame(time, left: liftLeft, right: liftRight)), [])
        }
        let endLeft = HandPoint(x: 0.25, y: 0.47)
        let endRight = HandPoint(x: 0.81, y: 0.50)
        for time in [0.85, 0.90] {
            XCTAssertEqual(trigger.consume(frame(time, left: endLeft, right: endRight)), [])
        }
        XCTAssertEqual(trigger.consume(frame(0.95, left: endLeft, right: endRight)), [.stop(0.85)])
    }

    func testGripCanStartFromShallowCameraAngle() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        for time in [0.55, 0.60, 0.65] {
            let hands = [
                HandObservation(position: HandPoint(x: 0.32, y: 0.80), isOpen: false, isGripping: true),
                HandObservation(position: HandPoint(x: 0.68, y: 0.80), isOpen: false, isGripping: true),
            ]
            XCTAssertEqual(trigger.consume(TableHandsFrame(timestamp: time, hands: hands, error: nil)),
                           time == 0.65 ? [.start(0.55)] : [])
        }
    }

    func testStableOpenHandsArmOnceAndAreSortedSpatially() {
        var trigger = TableHandsTrigger()
        var events: [TableHandsEvent] = []
        for index in 0...20 { events += trigger.consume(frame(Double(index) * 0.05, reversed: true)) }
        XCTAssertEqual(events, [.armed])
        XCTAssertEqual(trigger.phase, .armed)
    }

    func testEarlyReleaseRequiresAnEntireNewHold() {
        var trigger = TableHandsTrigger()
        for index in 0...8 { XCTAssertEqual(trigger.consume(frame(Double(index) * 0.05)), []) }
        XCTAssertEqual(trigger.consume(lifted(0.45)), [])
        XCTAssertEqual(trigger.phase, .waiting)
        arm(&trigger, start: 0.50)
    }

    func testMovingHandsRestartTheHoldInsteadOfAccumulatingTime() {
        var trigger = TableHandsTrigger()
        for time in [0.0, 0.1, 0.2] { XCTAssertEqual(trigger.consume(frame(time)), []) }
        let moved = HandPoint(x: 0.27, y: 0.80)
        for time in [0.3, 0.4, 0.5, 0.6, 0.7] {
            XCTAssertEqual(trigger.consume(frame(time, left: moved)), [])
        }
        XCTAssertEqual(trigger.consume(frame(0.8, left: moved)), [.armed])
    }

    func testSmallPalmJitterDoesNotPreventHolding() {
        var trigger = TableHandsTrigger()
        var events: [TableHandsEvent] = []
        for index in 0...10 {
            let jitter = index.isMultiple(of: 2) ? 0.01 : -0.01
            events += trigger.consume(frame(Double(index) * 0.05,
                                            left: HandPoint(x: leftRest.x + jitter, y: leftRest.y)))
        }
        XCTAssertEqual(events, [.armed])
    }

    func testCubeOrOneHandIsNeverTwoRestingHands() {
        var trigger = TableHandsTrigger()
        for index in 0...20 {
            let time = Double(index) * 0.05
            let sample = index.isMultiple(of: 2) ? unknown(time) : TableHandsFrame(
                timestamp: time, hands: [HandObservation(position: leftRest, isOpen: true)], error: nil)
            XCTAssertEqual(trigger.consume(sample), [])
        }
        XCTAssertEqual(trigger.phase, .waiting)
    }

    func testClosedOrPartiallyOpenPairCannotArm() {
        var trigger = TableHandsTrigger()
        for index in 0...20 {
            let sample = TableHandsFrame(timestamp: Double(index) * 0.05, hands: [
                HandObservation(position: leftRest, isOpen: true),
                HandObservation(position: rightRest, isOpen: false),
            ], error: nil)
            XCTAssertEqual(trigger.consume(sample), [])
        }
        XCTAssertEqual(trigger.phase, .waiting)
    }

    func testAmbiguousInvalidAndErroredObservationsResetSettling() {
        let extra = HandObservation(position: HandPoint(x: 0.5, y: 0.8), isOpen: true)
        let valid = frame(0.3).hands
        let invalidPairs: [[HandObservation]] = [
            valid + [extra], [extra, extra],
            [HandObservation(position: HandPoint(x: .nan, y: 0.8), isOpen: true), valid[1]],
            [HandObservation(position: HandPoint(x: -0.1, y: 0.8), isOpen: true), valid[1]],
        ]
        for hands in invalidPairs {
            var trigger = TableHandsTrigger()
            for time in [0.0, 0.1, 0.2] { _ = trigger.consume(frame(time)) }
            XCTAssertEqual(trigger.consume(TableHandsFrame(timestamp: 0.3, hands: hands, error: nil)), [])
            XCTAssertEqual(trigger.phase, .waiting)
            arm(&trigger, start: 0.35)
        }
        var trigger = TableHandsTrigger()
        _ = trigger.consume(frame(0))
        XCTAssertEqual(trigger.consume(TableHandsFrame(timestamp: 0.1, hands: valid, error: "Vision unavailable")), [])
        XCTAssertEqual(trigger.phase, .waiting)
    }

    func testBothPositivelyTrackedHandsMustExitAndConfirm() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        for time in [0.55, 0.60, 0.65] {
            XCTAssertEqual(trigger.consume(frame(time, left: leftLift)), [])
        }
        XCTAssertEqual(trigger.phase, .armed)
        XCTAssertEqual(trigger.consume(lifted(0.70)), [])
        XCTAssertEqual(trigger.consume(lifted(0.75)), [])
        XCTAssertEqual(trigger.consume(lifted(0.80)), [.start(0.70)])
        XCTAssertEqual(trigger.consume(lifted(0.85)), [])
    }

    func testBriefLiftAndReturnDisarmsWithoutStarting() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        XCTAssertEqual(trigger.consume(lifted(0.55)), [])
        XCTAssertEqual(trigger.consume(frame(0.60)), [.disarmed])
        XCTAssertEqual(trigger.phase, .waiting)
        XCTAssertEqual(trigger.consume(lifted(0.65)), [])
        arm(&trigger, start: 0.70)
    }

    func testReturningOnlyOneLiftedHandCancelsStaggeredRelease() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        XCTAssertEqual(trigger.consume(frame(0.55, left: leftLift)), [])
        XCTAssertEqual(trigger.consume(frame(0.60)), [.disarmed])
        XCTAssertEqual(trigger.consume(lifted(0.65)), [])
    }

    func testMissingHandsAreNotLiftEvidence() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        XCTAssertEqual(trigger.consume(unknown(0.55)), [])
        XCTAssertEqual(trigger.consume(unknown(0.65)), [])
        XCTAssertEqual(trigger.consume(unknown(0.75)), [.disarmed])
        XCTAssertEqual(trigger.consume(unknown(0.80)), [])
        XCTAssertEqual(trigger.phase, .waiting)
    }

    func testShortLossInvalidatesReleaseTimestampWithoutInventingExit() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        XCTAssertEqual(trigger.consume(lifted(0.55)), [])
        XCTAssertEqual(trigger.consume(unknown(0.60)), [])
        XCTAssertEqual(trigger.consume(lifted(0.65)), [])
        XCTAssertEqual(trigger.consume(lifted(0.70)), [])
        XCTAssertEqual(trigger.consume(lifted(0.75)), [.start(0.65)])
    }

    func testOneHandOrAmbiguousPairInvalidatesPendingRelease() {
        for invalid in [
            [HandObservation(position: leftLift, isOpen: false)],
            [HandObservation(position: leftLift, isOpen: false),
             HandObservation(position: leftLift, isOpen: false)],
            [HandObservation(position: leftLift, isOpen: false),
             HandObservation(position: rightLift, isOpen: false),
             HandObservation(position: HandPoint(x: 0.5, y: 0.5), isOpen: false)],
        ] {
            var trigger = TableHandsTrigger()
            arm(&trigger)
            _ = trigger.consume(lifted(0.55))
            XCTAssertEqual(trigger.consume(TableHandsFrame(timestamp: 0.60, hands: invalid, error: nil)), [])
            XCTAssertEqual(trigger.consume(lifted(0.65)), [])
            XCTAssertEqual(trigger.consume(lifted(0.70)), [])
            XCTAssertEqual(trigger.consume(lifted(0.75)), [.start(0.65)])
        }
    }

    func testReturnAfterShortTrackingLossStillDisarmsRelease() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        _ = trigger.consume(lifted(0.55))
        _ = trigger.consume(unknown(0.60))
        XCTAssertEqual(trigger.consume(frame(0.65)), [.disarmed])
    }

    func testRecoveredObservationCannotHideProlongedTrackingLoss() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        _ = trigger.consume(unknown(0.55))
        _ = trigger.consume(unknown(0.65))
        XCTAssertEqual(trigger.consume(lifted(0.75)), [.disarmed])
    }

    func testRunningStopsOnlyAfterStableOpenReturn() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        XCTAssertEqual(trigger.consume(frame(0.70, open: false)), [])
        XCTAssertEqual(trigger.consume(frame(0.75, open: false)), [])
        XCTAssertEqual(trigger.consume(frame(0.80)), [])
        XCTAssertEqual(trigger.consume(frame(0.85)), [])
        XCTAssertEqual(trigger.consume(frame(0.90)), [.stop(0.80)])
        XCTAssertEqual(trigger.phase, .stopped)
    }

    func testStaggeredReturnUsesLaterInitialArrival() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        XCTAssertEqual(trigger.consume(frame(0.70, right: rightLift)), [])
        XCTAssertEqual(trigger.consume(frame(0.75, right: rightLift)), [])
        XCTAssertEqual(trigger.consume(frame(0.80)), [])
        XCTAssertEqual(trigger.consume(frame(0.85)), [])
        XCTAssertEqual(trigger.consume(frame(0.90)), [.stop(0.80)])
    }

    func testBriefReturnDoesNotStopOrAccumulateConfirmation() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        XCTAssertEqual(trigger.consume(frame(0.70)), [])
        XCTAssertEqual(trigger.consume(lifted(0.75)), [])
        XCTAssertEqual(trigger.consume(frame(0.80)), [])
        XCTAssertEqual(trigger.consume(lifted(0.85)), [])
        XCTAssertEqual(trigger.consume(frame(0.90)), [])
        XCTAssertEqual(trigger.consume(frame(0.95)), [])
        XCTAssertEqual(trigger.consume(frame(1.0)), [.stop(0.90)])
    }

    func testMotionNearTheRestingHeightRestartsStopConfirmation() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        XCTAssertEqual(trigger.consume(frame(0.70)), [])
        let moved = HandPoint(x: 0.27, y: 0.80)
        XCTAssertEqual(trigger.consume(frame(0.75, left: moved)), [])
        XCTAssertEqual(trigger.consume(frame(0.80)), [])
        XCTAssertEqual(trigger.consume(frame(0.85, left: moved)), [])
        XCTAssertEqual(trigger.consume(frame(0.90, left: moved)), [])
        XCTAssertEqual(trigger.consume(frame(0.95, left: moved)), [.stop(0.85)])
    }

    func testRunningTrackingLossNeverStopsAndClearsReturnCandidate() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        _ = trigger.consume(frame(0.70))
        XCTAssertEqual(trigger.consume(unknown(0.75, error: "Request failed")), [])
        XCTAssertEqual(trigger.consume(unknown(0.85)), [])
        XCTAssertEqual(trigger.consume(unknown(0.95)), [])
        XCTAssertEqual(trigger.phase, .running)
        XCTAssertEqual(trigger.consume(frame(1.0)), [])
        XCTAssertEqual(trigger.consume(frame(1.05)), [])
        XCTAssertEqual(trigger.consume(frame(1.10)), [.stop(1.0)])
    }

    func testOneClosedHandInvalidatesAStopCandidate() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        _ = trigger.consume(frame(0.70))
        let closed = TableHandsFrame(timestamp: 0.75, hands: [
            HandObservation(position: leftRest, isOpen: true),
            HandObservation(position: rightRest, isOpen: false),
        ], error: nil)
        XCTAssertEqual(trigger.consume(closed), [])
        XCTAssertEqual(trigger.consume(frame(0.80)), [])
        XCTAssertEqual(trigger.consume(frame(0.85)), [])
        XCTAssertEqual(trigger.consume(frame(0.90)), [.stop(0.80)])
    }

    func testStaleAndDuplicateSamplesDoNotChangeCandidates() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        _ = trigger.consume(lifted(0.55))
        XCTAssertEqual(trigger.consume(unknown(0.54)), [])
        XCTAssertEqual(trigger.consume(frame(0.55)), [])
        XCTAssertEqual(trigger.consume(unknown(.nan)), [])
        XCTAssertEqual(trigger.consume(unknown(.infinity)), [])
        XCTAssertEqual(trigger.consume(lifted(0.60)), [])
        XCTAssertEqual(trigger.consume(lifted(0.65)), [.start(0.55)])
        _ = trigger.consume(frame(0.70))
        XCTAssertEqual(trigger.consume(lifted(0.69)), [])
        XCTAssertEqual(trigger.consume(frame(0.75)), [])
        XCTAssertEqual(trigger.consume(frame(0.80)), [.stop(0.70)])
        XCTAssertEqual(trigger.consume(frame(0.90)), [])
    }

    func testLongSampleGapCannotInstantlyArmStartOrStop() {
        var settling = TableHandsTrigger()
        _ = settling.consume(frame(0))
        XCTAssertEqual(settling.consume(frame(1)), [])
        XCTAssertEqual(settling.phase, .settling)
        for time in [1.1, 1.2, 1.3, 1.4] { XCTAssertEqual(settling.consume(frame(time)), []) }
        XCTAssertEqual(settling.consume(frame(1.5)), [.armed])

        var armed = TableHandsTrigger()
        arm(&armed)
        _ = armed.consume(lifted(0.55))
        XCTAssertEqual(armed.consume(lifted(1.0)), [.disarmed])
        XCTAssertEqual(armed.phase, .waiting)

        var running = TableHandsTrigger()
        run(&running)
        _ = running.consume(frame(0.70))
        XCTAssertEqual(running.consume(frame(1.0)), [])
        XCTAssertEqual(running.consume(frame(1.05)), [])
        XCTAssertEqual(running.consume(frame(1.1)), [.stop(1.0)])
    }

    func testDelayedConfirmationReportsGestureTimeNotDeliveryTime() {
        var trigger = TableHandsTrigger()
        arm(&trigger, start: 100)
        XCTAssertEqual(trigger.consume(lifted(100.55)), [])
        XCTAssertEqual(trigger.consume(lifted(100.73)), [.start(100.55)])
        XCTAssertEqual(trigger.consume(frame(100.80)), [])
        XCTAssertEqual(trigger.consume(frame(100.97)), [.stop(100.80)])
    }

    func testStoppedIsLatchedUntilExplicitResetAndDoesNotDuplicateEvents() {
        var trigger = TableHandsTrigger()
        run(&trigger)
        _ = trigger.consume(frame(0.70))
        _ = trigger.consume(frame(0.75))
        XCTAssertEqual(trigger.consume(frame(0.80)), [.stop(0.70)])
        for index in 17...30 {
            let time = Double(index) * 0.05
            XCTAssertEqual(trigger.consume(index.isMultiple(of: 2) ? frame(time) : lifted(time)), [])
        }
        XCTAssertEqual(trigger.phase, .stopped)
        trigger.reset()
        XCTAssertEqual(trigger.phase, .waiting)
        arm(&trigger) // Reset also clears the previous camera timestamp epoch.
    }

    func testInterruptionResetDiscardsArmedAndRunningCandidates() {
        var trigger = TableHandsTrigger()
        arm(&trigger)
        _ = trigger.consume(lifted(0.55))
        trigger.reset()
        XCTAssertEqual(trigger.consume(lifted(0.60)), [])
        XCTAssertEqual(trigger.phase, .waiting)
        trigger.reset()
        run(&trigger)
        _ = trigger.consume(frame(0.70))
        trigger.reset()
        XCTAssertEqual(trigger.phase, .waiting)
        arm(&trigger, start: 0.75)
    }
}
