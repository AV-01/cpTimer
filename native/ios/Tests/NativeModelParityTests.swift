import Foundation
import XCTest
@testable import CubeVision

/// These cases execute Apple's model runtime; an ORT provider availability flag
/// or a successful model load is not a parity test. Inputs are synthetic, never
/// footage taken from a user. The simulator does not measure ANE placement.
final class NativeModelParityTests: XCTestCase {
    private struct Case: Decodable {
        let edge: Int
        let `case`: Int
        let dims: [Int]
        let output: [Float]
    }

    func testAppleModelsPreserveRawCoordinatesAndProbabilities() throws {
        let root = try XCTUnwrap(Bundle.main.resourceURL).appendingPathComponent("Models")
        let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: root.appendingPathComponent("parity.json")))
        for edge in [640, 256] {
            let name = edge == 640 ? "cube-bbox-640" : "cube-pose-256"
            let model = try CVCubeModel(path: root.appendingPathComponent(name + ".mlmodelc").path, edge: edge)
            XCTAssertTrue(model.backendDescription.contains("Apple Core ML"))
            for item in cases.filter({ $0.edge == edge }) {
                var input = [Float](repeating: 0, count: 3 * edge * edge)
                if item.case != 0 {
                    for (channel, multiplier) in [1, 3, 7].enumerated() {
                        for i in 0..<(edge * edge) {
                            input[channel * edge * edge + i] = Float((i * multiplier) % 251) / 250
                        }
                    }
                }
                let actual = try input.withUnsafeBytes { bytes in
                    try model.run(bytes: try XCTUnwrap(bytes.baseAddress), count: UInt(bytes.count))
                }
                XCTAssertEqual(actual.dims.map(\.intValue), item.dims)
                XCTAssertEqual(actual.data.count / MemoryLayout<Float>.size, item.output.count)
                let anchors = item.dims[2]
                var maxCoordinateError: Float = 0
                var maxProbabilityError: Float = 0
                var totalProbabilityError: Float = 0
                var probabilities = 0
                actual.data.withUnsafeBytes { raw in
                    let values = raw.bindMemory(to: Float.self)
                    for index in item.output.indices {
                        let expected = item.output[index]
                        let observed = values[index]
                        XCTAssertTrue(observed.isFinite)
                        let channel = index / anchors
                        let difference = abs(observed - expected)
                        if channel < 4 || (edge == 256 && (channel == 13 || channel == 14)) {
                            maxCoordinateError = max(maxCoordinateError, difference)
                        } else {
                            maxProbabilityError = max(maxProbabilityError, difference)
                            totalProbabilityError += difference
                            probabilities += 1
                        }
                    }
                }
                // fp16 arithmetic is allowed; channel order, raw coordinate
                // scale, sigmoid/class semantics and output dimensions aren't.
                XCTAssertLessThan(maxCoordinateError, 3, "\(name) case \(item.case)")
                XCTAssertLessThan(maxProbabilityError, 0.05, "\(name) case \(item.case)")
                XCTAssertLessThan(totalProbabilityError / Float(max(1, probabilities)), 0.003, "\(name) case \(item.case)")
                print("Apple parity: \(name) case \(item.case), max coordinate error \(maxCoordinateError), probability error \(maxProbabilityError)")
            }
        }
    }
}
