import XCTest
@testable import CubeVision

final class SolveTimingTests: XCTestCase {
    func testManualTimingKeepsExistingOrigin() throws {
        let timing = SolveTiming(recordingStart: 100)
        XCTAssertEqual(timing.milliseconds(at: 100.035), 35, accuracy: 0.0001)
        XCTAssertEqual(try timing.stopMilliseconds(at: 112.5, now: 112.5), 12_500, accuracy: 0.0001)
    }

    func testDetectedEndpointsExcludeArmingAndRecognitionDelays() throws {
        var timing = SolveTiming(recordingStart: 100, armed: true)
        try timing.activate(at: 101.2, now: 101.35)
        XCTAssertEqual(timing.milliseconds(at: 100.035), -1_165, accuracy: 0.0001)
        XCTAssertEqual(timing.milliseconds(at: 101.25), 50, accuracy: 0.0001)
        XCTAssertEqual(try timing.stopMilliseconds(at: 110.4, now: 110.6), 9_200, accuracy: 0.0001)
        XCTAssertEqual(timing.milliseconds(at: 111), 9_800, accuracy: 0.0001)
    }

    func testMissedFutureAndDuplicateStartsCannotChangeOrigin() throws {
        var timing = SolveTiming(recordingStart: 100, armed: true)
        XCTAssertThrowsError(try timing.activate(at: 99.99, now: 101))
        XCTAssertThrowsError(try timing.activate(at: 102, now: 101))
        XCTAssertThrowsError(try timing.activate(at: .nan, now: 101))
        XCTAssertNil(timing.solveStart)
        try timing.activate(at: 100.5, now: 101)
        XCTAssertThrowsError(try timing.activate(at: 100.6, now: 101))
        XCTAssertEqual(timing.solveStart, 100.5)
    }

    func testRecognitionGapIsRepairedEvenBelowNormalMissingFrameThreshold() {
        XCTAssertEqual(SolveTiming.repairIntervals([], initialEndMs: 140), [[0, 140]])
        XCTAssertEqual(SolveTiming.repairIntervals([[0, 399], [800, 1_200]], initialEndMs: 400),
                       [[0, 400], [800, 1_200]])
        XCTAssertEqual(SolveTiming.repairIntervals([[100, 300], [250, 500]], initialEndMs: 150),
                       [[0, 500]])
        XCTAssertEqual(SolveTiming.repairIntervals([[500, 800]], initialEndMs: nil), [[500, 800]])
        XCTAssertEqual(SolveTiming.repairIntervals([], initialEndMs: 0), [])
    }

    func testStopRequiresStartedCurrentRecordingAndFiniteTimestamp() throws {
        var timing = SolveTiming(recordingStart: 100, armed: true)
        XCTAssertThrowsError(try timing.stopMilliseconds(at: 101, now: 101))
        try timing.activate(at: 100.5, now: 101)
        XCTAssertThrowsError(try timing.stopMilliseconds(at: 100.4, now: 101))
        XCTAssertThrowsError(try timing.stopMilliseconds(at: 102, now: 101))
        XCTAssertThrowsError(try timing.stopMilliseconds(at: .infinity, now: 101))
    }
}
