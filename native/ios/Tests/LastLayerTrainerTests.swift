import Foundation
import XCTest
@testable import CubeVision

final class LastLayerTrainerTests: XCTestCase {
    func testCatalogContainsAll57OllAnd21PllCases() {
        let olls = LastLayerCatalog.cases(in: .oll)
        let plls = LastLayerCatalog.cases(in: .pll)
        XCTAssertEqual(olls.count, 57)
        XCTAssertEqual(plls.count, 21)
        XCTAssertEqual(Set(olls.map(\.id)).count, 57)
        XCTAssertEqual(Set(plls.map(\.id)).count, 21)
    }

    func testNormalizeCaseIdHandlesNativeCoachFormatsAndSkips() {
        XCTAssertEqual(LastLayerCatalog.normalizeCaseId(label: "OLL", caseName: "OLL 27"), "oll-27")
        XCTAssertEqual(LastLayerCatalog.normalizeCaseId(label: "OLL", caseName: "27"), "oll-27")
        XCTAssertEqual(LastLayerCatalog.normalizeCaseId(label: "PLL", caseName: "T Perm"), "pll-T")
        XCTAssertEqual(LastLayerCatalog.normalizeCaseId(label: "PLL", caseName: "PLL Ua"), "pll-Ua")
        XCTAssertEqual(LastLayerCatalog.normalizeCaseId(label: "PLL", caseName: "Jb-perm"), "pll-Jb")
        XCTAssertNil(LastLayerCatalog.normalizeCaseId(label: "OLL", caseName: "OLL skip"))
        XCTAssertNil(LastLayerCatalog.normalizeCaseId(label: "PLL", caseName: "PLL skip"))
        XCTAssertNil(LastLayerCatalog.normalizeCaseId(label: "F2L", caseName: "FL"))
    }

    func testInvertAlgRoundTrips() {
        let alg = "R U R' U' R' F R2 U' R' U' R U R' F'"
        let setup = LastLayerCatalog.invertAlg(alg)
        XCTAssertEqual(LastLayerCatalog.invertAlg(setup), alg)
        XCTAssertEqual(LastLayerCatalog.invertAlg("M2 U M U2 M' U M2"), "M2 U' M U2 M' U' M2")
    }

    func testSummaryCombinesSolveAndDrillProgressAndRanksWeak() {
        let t1 = Date(timeIntervalSince1970: 100)
        let t2 = Date(timeIntervalSince1970: 200)
        let observations = [
            LastLayerObservation(caseId: "pll-T", durationMs: 1_500, date: t1, source: .solve),
            LastLayerObservation(caseId: "pll-T", durationMs: 1_100, date: t2, source: .drill),
            LastLayerObservation(caseId: "pll-Ua", durationMs: 2_800, date: t2, source: .solve),
        ]
        let statuses: [String: LastLayerStatus] = ["pll-T": .learned, "pll-Ua": .learning]
        let stats = LastLayerCatalog.summarize(set: .pll, observations: observations, statuses: statuses)
        let tStats = stats.first { $0.caseDef.id == "pll-T" }
        XCTAssertEqual(tStats?.solveCount, 1)
        XCTAssertEqual(tStats?.drillCount, 1)
        XCTAssertEqual(tStats?.avgMs, 1_300)
        XCTAssertEqual(tStats?.bestMs, 1_100)
        XCTAssertEqual(tStats?.status, .learned)
        XCTAssertEqual(LastLayerCatalog.rankedWeak(from: stats).first?.caseDef.id, "pll-Ua")
    }

    func testStorePersistsState() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = LastLayerTrainerStore(folder: folder)
        XCTAssertEqual(try store.load(), LastLayerPersistedState())
        let state = LastLayerPersistedState(
            statuses: ["oll-27": .learned],
            drills: [LastLayerObservation(caseId: "oll-27", durationMs: 920, date: Date(timeIntervalSince1970: 5), source: .drill)]
        )
        try store.save(state)
        XCTAssertEqual(try store.load(), state)
    }

    func testAll57OllAnd21PllDiagramsVerifyWithSimulator() {
        for oll in LastLayerCatalog.cases(in: .oll) {
            let state = LastLayerCube.caseFacelets(for: oll.alg)
            let resolved = LastLayerCube.apply(oll.alg, to: state)
            XCTAssertTrue(LastLayerCube.isSolved(resolved), "OLL failed round-trip: \(oll.id) (\(oll.alg))")
            XCTAssertTrue(LastLayerCube.isOllSolved(resolved), "OLL did not orient U: \(oll.id)")
        }
        for pll in LastLayerCatalog.cases(in: .pll) {
            let state = LastLayerCube.caseFacelets(for: pll.alg)
            let resolved = LastLayerCube.apply(pll.alg, to: state)
            XCTAssertTrue(LastLayerCube.isSolved(resolved), "PLL failed round-trip: \(pll.id) (\(pll.alg))")
        }
    }
}
