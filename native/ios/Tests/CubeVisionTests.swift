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

    func testBundledModelsProcessOneUnsolvableCameraFrame() throws {
        let (context, core) = try loadCore()
        let models = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("Models", isDirectory: true)
        let vision = try DeviceVision(context: context, models: models)
        var image: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, 160, 240, kCVPixelFormatType_32BGRA, nil, &image), kCVReturnSuccess)
        let buffer = try XCTUnwrap(image)
        XCTAssertEqual(CVPixelBufferLockBaseAddress(buffer, []), kCVReturnSuccess)
        if let bytes = CVPixelBufferGetBaseAddress(buffer) { memset(bytes, 0, CVPixelBufferGetDataSize(buffer)) }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        try vision.observe(buffer, frame: 0, tMs: 0)
        XCTAssertEqual(core.invokeMethod("count", withArguments: [])?.toInt32(), 1)
        XCTAssertEqual(core.invokeMethod("solve", withArguments: ["R", 300, "U", "F", false])?.toString(), "null")
    }
}
