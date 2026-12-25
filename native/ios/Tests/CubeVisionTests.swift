import CoreVideo
import XCTest
@testable import CubeVision

@MainActor final class CubeVisionTests: XCTestCase {
    func testLocalScrambleUsesLegalFaceTurns() async throws {
        let core = try await CoreRuntime.make()
        let scramble = try await core.call("scramble")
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

    func testBundledModelsProcessOneUnsolvableCameraFrame() async throws {
        let core = try await CoreRuntime.make()
        let models = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("Models", isDirectory: true)
        let vision = try DeviceVision(core: core, models: models)
        XCTAssertTrue(vision.backend.contains("neural 192"))
        XCTAssertFalse(vision.diagnostics.isEmpty)
        var image: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 160, 240, kCVPixelFormatType_32BGRA, nil, &image), kCVReturnSuccess)
        let buffer = try XCTUnwrap(image)
        XCTAssertEqual(CVPixelBufferLockBaseAddress(buffer, []), kCVReturnSuccess)
        if let bytes = CVPixelBufferGetBaseAddress(buffer) { memset(bytes, 0, CVPixelBufferGetDataSize(buffer)) }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        try await vision.observe(buffer, frame: 0, tMs: 0)
        let count = try await core.call("count")
        XCTAssertEqual(count, "1")
        let solve = try await core.call("solve", ["R", 300, "U", "F", false])
        XCTAssertEqual(solve, "null")
        let text = try await core.call("diagnostics", [300])
        let diagnostic = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        let attempt = try XCTUnwrap(diagnostic["attempt"] as? [String: Any])
        XCTAssertEqual(attempt["reason"] as? String, "finish-not-observed")
        XCTAssertEqual(diagnostic["cubeFoundFrames"] as? Int, 0)
        XCTAssertEqual(diagnostic["detectorCalls"] as? Int, 0)
        XCTAssertEqual(diagnostic["poseCalls"] as? Int, 1)

        // Poor texture is not allowed to turn a 20 Hz flow stream into 20 Hz ML.
        try await vision.observe(buffer, frame: 1, tMs: 50)
        try await vision.observe(buffer, frame: 2, tMs: 100)
        let after = try await core.call("diagnostics", [300])
        let budget = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(after.utf8)) as? [String: Any])
        XCTAssertEqual(budget["poseCalls"] as? Int, 2)
        XCTAssertEqual(budget["flowCalls"] as? Int, 1)
        let refused = try await core.call("solve", ["R", 300, "U", "F", false])
        XCTAssertEqual(refused, "null")
    }
}
