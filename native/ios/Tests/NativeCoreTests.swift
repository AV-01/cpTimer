import Foundation
import XCTest
@testable import CubeVision

final class NativeCoreTests: XCTestCase {
    private func take(_ ptr: UnsafeMutablePointer<CChar>?) -> String {
        guard let ptr else { return "" }
        defer { cube_core_free_string(ptr) }
        return String(cString: ptr)
    }

    func testNativeCoreGeneratesScrambleAndPreview() throws {
        let core = try XCTUnwrap(cube_core_create())
        defer { cube_core_destroy(core) }
        let scramble = take(cube_core_scramble(core))
        let moves = scramble.split(separator: " ")
        XCTAssertEqual(moves.count, 25)
        for (index, move) in moves.enumerated() {
            XCTAssertNotNil(move.range(of: "^[UDLRFB]['2]?$", options: .regularExpression))
            if index > 0 { XCTAssertNotEqual(move.first, moves[index - 1].first) }
        }
        let solved = take(cube_core_preview(""))
        XCTAssertEqual(solved, "UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB")
        let afterR = take(cube_core_preview("R"))
        XCTAssertEqual(afterR.count, 54)
        XCTAssertNotEqual(afterR, solved)
    }

    func testNativeCoreMissingRangesAndRepair() throws {
        let core = try XCTUnwrap(cube_core_create())
        defer { cube_core_destroy(core) }
        XCTAssertEqual(take(cube_core_missing_ranges_json(core, 1000)), "[[0,1000]]")
        var f = CubeFlowFeatureC(x: 10, y: 10, confidence: 0.9, color: 1, kind: -1)
        XCTAssertFalse(cube_core_observe_flow(core, &f, 1, 0, 0))
        XCTAssertFalse(cube_core_observe_flow(core, nil, 0, 1, 200))
        XCTAssertFalse(cube_core_observe_flow(core, nil, 0, 2, 800))
        XCTAssertEqual(take(cube_core_missing_ranges_json(core, 1000)), "[[201,799]]")

        cube_core_begin_repair(core)
        _ = cube_core_observe_flow(core, nil, 0, 3, 400)
        _ = cube_core_observe_flow(core, nil, 0, 4, 600)
        _ = cube_core_observe_flow(core, nil, 0, 5, 600)
        cube_core_end_repair(core)
        XCTAssertEqual(take(cube_core_missing_ranges_json(core, 1000)), "[]")
        XCTAssertEqual(cube_core_count(core), 5)
        XCTAssertEqual(cube_core_last_t_ms(core), 600)

        var tracked = CubeTrackedBoxC(valid: true, minX: 1, minY: 1, maxX: 2, maxY: 2, featureCount: 1)
        let rawZeros = [Float](repeating: 0, count: 16 * 756)
        _ = rawZeros.withUnsafeBufferPointer { buf in
            cube_core_observe_neural_cropped(core, buf.baseAddress, 756, 6, 700, 10, 20, 0.5, 0, 4, &tracked)
        }
        XCTAssertFalse(tracked.valid)
        XCTAssertEqual(tracked.featureCount, 0)
        XCTAssertEqual(cube_core_last_t_ms(core), 700)
    }

    func testNativePipelineCancelAndReset() async throws {
        let pipeline = CubePipeline()
        let first = try await pipeline.newScramble()
        XCTAssertFalse(first.isEmpty)
        pipeline.cancel()
        try await pipeline.begin()
        let second = try await pipeline.newScramble()
        XCTAssertFalse(second.isEmpty)
        let diag = try await pipeline.diagnosticReport()
        XCTAssertEqual(diag.liveFrames, 0)
    }
}
