import CoreVideo
import XCTest
@testable import CubeVision

final class CubeVisionTests: XCTestCase {
    func testLocalScrambleUsesLegalFaceTurns() async throws {
        let pipeline = CubePipeline()
        let scramble = try await pipeline.newScramble()
        let moves = scramble.split(separator: " ")
        XCTAssertEqual(moves.count, 25)
        for (i, move) in moves.enumerated() {
            XCTAssertNotNil(move.range(of: "^[UDLRFB]['2]?$", options: .regularExpression))
            if i > 0 { XCTAssertNotEqual(move.first, moves[i - 1].first) }
        }
    }

    func testVideoScanProgressUsesElapsedMediaBetweenRecordingBounds() {
        let replay = VideoScanProgress(startMs: 35, endMs: 4_035)
        XCTAssertEqual(replay.fraction(at: 0), 0)
        XCTAssertEqual(replay.fraction(at: 1_035), 0.25)
        XCTAssertEqual(replay.fraction(at: 4_035), 1)
        XCTAssertEqual(replay.fraction(at: 4_500), 1)
        XCTAssertEqual(VideoScanProgress(startMs: 35, endMs: 35).fraction(at: 35), 0)
    }

    func testGuideMatchesNativeCropForPortraitAndLandscape() {
        let portrait = GuidedRegion(width: 720, height: 1280)
        XCTAssertEqual(portrait.x, 0); XCTAssertEqual(portrait.y, 640)
        XCTAssertEqual(portrait.width, 720); XCTAssertEqual(portrait.height, 640)
        XCTAssertEqual(portrait.fittedWidth, 192); XCTAssertEqual(portrait.fittedHeight, 171)
        XCTAssertEqual(portrait.padX, 0); XCTAssertEqual(portrait.padY, 10)
        let landscape = GuidedRegion(width: 1280, height: 720)
        XCTAssertEqual(landscape.x, 0); XCTAssertEqual(landscape.y, 360)
        XCTAssertEqual(landscape.width, 1280); XCTAssertEqual(landscape.height, 360)
        XCTAssertEqual(landscape.fittedWidth, 192); XCTAssertEqual(landscape.fittedHeight, 54)
        XCTAssertEqual(landscape.padX, 0); XCTAssertEqual(landscape.padY, 69)
        let odd = GuidedRegion(width: 721, height: 1281)
        XCTAssertEqual(odd.y, 640); XCTAssertEqual(odd.height, 641)
        XCTAssertEqual(odd.fittedWidth, 192); XCTAssertEqual(odd.fittedHeight, 171)
        XCTAssertEqual(odd.padX, 0); XCTAssertEqual(odd.padY, 10)
    }

    func testBundledModelsProcessOneUnsolvableCameraFrame() throws {
        let core = try XCTUnwrap(cube_core_create())
        defer { cube_core_destroy(core) }
        let models = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("Models", isDirectory: true)
        let vision = try DeviceVision(core: core, models: models)
        XCTAssertTrue(vision.backend.contains("Native ANE/C++ 192"))
        XCTAssertFalse(vision.diagnostics.isEmpty)

        var image: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 160, 240, kCVPixelFormatType_32BGRA, nil, &image), kCVReturnSuccess)
        let buffer = try XCTUnwrap(image)
        XCTAssertEqual(CVPixelBufferLockBaseAddress(buffer, []), kCVReturnSuccess)
        if let bytes = CVPixelBufferGetBaseAddress(buffer) { memset(bytes, 0, CVPixelBufferGetDataSize(buffer)) }
        CVPixelBufferUnlockBaseAddress(buffer, [])

        try vision.observe(buffer, frame: 0, tMs: 0)
        XCTAssertEqual(cube_core_count(core), 1)

        let solvePtr = cube_core_solve_json(core, "R", 300, "U", "F", false, 80)
        let solveText = solvePtr.map { String(cString: $0) } ?? ""
        cube_core_free_string(solvePtr)
        XCTAssertEqual(solveText, "null")
        XCTAssertEqual(cube_core_last_reason(core).map { String(cString: $0) }, "finish-not-observed")

        let diagPtr = cube_core_diagnostics_json(core, 300, "native-ane-192", Int32(vision.poseCalls), 0, 0, 0)
        let diagText = diagPtr.map { String(cString: $0) } ?? "{}"
        cube_core_free_string(diagPtr)
        let diagnostic = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(diagText.utf8)) as? [String: Any])
        XCTAssertEqual(diagnostic["cubeFoundFrames"] as? Int, 0)
        XCTAssertEqual(diagnostic["detectorCalls"] as? Int, 0)
        XCTAssertEqual(diagnostic["poseCalls"] as? Int, 1)
    }
}
