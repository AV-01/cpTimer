import CoreVideo
import JavaScriptCore
import XCTest
@testable import CubeVision

final class CubeVisionTests: XCTestCase {
    private func loadCore() throws -> (JSContext, JSValue) {
        let script = try XCTUnwrap(Bundle.main.url(forResource: "CubeCore", withExtension: "js"))
        let context = try XCTUnwrap(JSContext())
        context.evaluateScript(try String(contentsOf: script, encoding: .utf8), withSourceURL: script)
        XCTAssertNil(context.exception, context.exception?.toString() ?? "")
        return (context, try XCTUnwrap(context.objectForKeyedSubscript("CubeCore")))
    }

    func testLocalScrambleUsesLegalFaceTurns() throws {
        let (context, core) = try loadCore()
        let scramble = try XCTUnwrap(core.invokeMethod("scramble", withArguments: [])?.toString())
        XCTAssertNil(context.exception)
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

    func testBundledModelsProcessOneUnsolvableCameraFrame() throws {
        let (context, core) = try loadCore()
        let models = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("Models", isDirectory: true)
        let vision = try DeviceVision(context: context, models: models)
        XCTAssertTrue(vision.backend.contains("Core ML"))
        XCTAssertFalse(vision.diagnostics.isEmpty)
        var image: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 160, 240, kCVPixelFormatType_32BGRA, nil, &image), kCVReturnSuccess)
        let buffer = try XCTUnwrap(image)
        XCTAssertEqual(CVPixelBufferLockBaseAddress(buffer, []), kCVReturnSuccess)
        if let bytes = CVPixelBufferGetBaseAddress(buffer) { memset(bytes, 0, CVPixelBufferGetDataSize(buffer)) }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        try vision.observe(buffer, frame: 0, tMs: 0)
        XCTAssertEqual(core.invokeMethod("count", withArguments: [])?.toInt32(), 1)
        XCTAssertEqual(core.invokeMethod("solve", withArguments: ["R", 300, "U", "F", false])?.toString(), "null")
        let text = try XCTUnwrap(core.invokeMethod("diagnostics", withArguments: [300])?.toString())
        let diagnostic = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        let attempt = try XCTUnwrap(diagnostic["attempt"] as? [String: Any])
        XCTAssertEqual(attempt["reason"] as? String, "finish-not-observed")
        XCTAssertEqual(diagnostic["cubeFoundFrames"] as? Int, 0)
    }
}
