import Foundation
import XCTest
@testable import CubeVision

final class SparseOpticalFlowTests: XCTestCase {
    private let edge = 192
    private let centers = [(48, 48), (96, 88), (144, 136)]

    // Spatially smooth, two-dimensional texture remains visible at pyramid level 2.
    private func frame(dx: Int = 0, dy: Int = 0, missing: Int? = nil, recolor: Int? = nil) -> Data {
        var pixels = [UInt8](repeating: 0, count: edge * edge * 4)
        for y in 0..<edge {
            for x in 0..<edge {
                let index = (y * edge + x) * 4
                pixels[index + 3] = 255
                for (n, center) in centers.enumerated() where n != missing {
                    let px = x - dx - center.0, py = y - dy - center.1
                    guard abs(px) <= 19, abs(py) <= 19 else { continue }
                    let texture = 28 * sin(Double(px) * 0.35) + 25 * cos(Double(py) * 0.29) + 18 * sin(Double(px + py) * 0.23)
                    let base = n == recolor ? [40.0, 80.0, 200.0] : [180.0, 80.0, 45.0]
                    for c in 0..<3 {
                        pixels[index + c] = UInt8(max(0, min(255, Int(base[c] + texture))))
                    }
                }
            }
        }
        return Data(pixels)
    }

    private func features() -> [FlowFeature] {
        centers.enumerated().map { index, center in
            FlowFeature(x: Double(center.0), y: Double(center.1), confidence: 0.9, color: "R", kind: index)
        }
    }

    func testStationaryAndTranslatedPatchesKeepStickerCenters() {
        let flow = SparseOpticalFlow()
        flow.seed(rgba: frame(), features: features())
        let stationary = flow.track(rgba: frame())
        XCTAssertTrue(stationary.accepted)
        XCTAssertEqual(stationary.features.count, 3)
        for (actual, expected) in zip(stationary.features, features()) {
            XCTAssertEqual(actual.x, expected.x, accuracy: 0.15)
            XCTAssertEqual(actual.y, expected.y, accuracy: 0.15)
        }
        let moved = flow.track(rgba: frame(dx: 4, dy: -3))
        XCTAssertTrue(moved.accepted)
        XCTAssertEqual(moved.features.count, 3)
        for (actual, expected) in zip(moved.features, features()) {
            XCTAssertEqual(actual.x, expected.x + 4, accuracy: 0.7)
            XCTAssertEqual(actual.y, expected.y - 3, accuracy: 0.7)
            XCTAssertEqual(actual.color, "R")
            XCTAssertEqual(actual.kind, expected.kind)
        }
    }

    func testOcclusionAndOutsideFeaturesReduceCoverage() {
        let flow = SparseOpticalFlow()
        var input = features()
        input[2].x = -1
        flow.seed(rgba: frame(), features: input)
        let result = flow.track(rgba: frame(missing: 0))
        XCTAssertFalse(result.accepted)
        XCTAssertEqual(result.features.count, 1)
        XCTAssertEqual(result.features.first?.kind, 1)
        XCTAssertEqual(result.trackedFraction, 1.0 / 3.0, accuracy: 0.001)
    }

    func testRecoloredStickerIsNotReturnedWithStaleLabel() {
        let flow = SparseOpticalFlow()
        flow.seed(rgba: frame(), features: features())
        let result = flow.track(rgba: frame(recolor: 1))
        XCTAssertFalse(result.features.contains { $0.kind == 1 })
        XCTAssertEqual(result.features.count, 2)
        XCTAssertEqual(result.trackedFraction, 2.0 / 3.0, accuracy: 0.001)
    }

    func testBoundedTrackingCostOnShortTranslationSequence() {
        let flow = SparseOpticalFlow()
        flow.seed(rgba: frame(), features: features())
        let frames = (0..<12).map { frame(dx: ($0 % 4) * 2, dy: -($0 % 3)) }
        let start = ProcessInfo.processInfo.systemUptime
        var tracked = 0
        for image in frames { if flow.track(rgba: image).accepted { tracked += 1 } }
        let milliseconds = (ProcessInfo.processInfo.systemUptime - start) * 1000
        XCTAssertGreaterThanOrEqual(tracked, 10)
        print("Sparse LK simulator: \(milliseconds / Double(frames.count)) ms/frame; not an iPhone benchmark")
    }

    func testFlatOrOneDimensionalTextureDoesNotInventMotion() {
        var pixels = [UInt8](repeating: 255, count: edge * edge * 4)
        for y in 0..<edge {
            for x in 0..<edge {
                let value: UInt8 = (x / 8) % 2 == 0 ? 50 : 200
                let index = (y * edge + x) * 4
                pixels[index] = value; pixels[index + 1] = value; pixels[index + 2] = value
            }
        }
        let flow = SparseOpticalFlow()
        flow.seed(rgba: Data(pixels), features: features())
        let result = flow.track(rgba: Data(pixels))
        XCTAssertFalse(result.accepted)
        XCTAssertTrue(result.features.isEmpty)
        XCTAssertEqual(result.trackedFraction, 0)
    }
}
