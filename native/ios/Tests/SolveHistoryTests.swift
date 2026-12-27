import Foundation
import XCTest
@testable import CubeVision

final class SolveHistoryTests: XCTestCase {
    private func entry(_ number: Int, _ timeMs: Double, _ penalty: SolveHistoryEntry.Penalty = .ok) -> SolveHistoryEntry {
        SolveHistoryEntry(videoName: "\(number).mov", scramble: "R2",
                          date: Date(timeIntervalSince1970: Double(number)), timeMs: timeMs, penalty: penalty)
    }

    func testCurrentAveragesTrimFivePercentAndUseLatestResults() {
        let history = (1...102).map { entry($0, Double($0) * 1_000) }
        let stats = SolveHistoryStats(history)
        XCTAssertEqual(stats.ao5, 100_000)
        XCTAssertEqual(stats.ao12, 96_500)
        XCTAssertEqual(stats.ao100, 52_500)
        XCTAssertEqual(stats.best, 1_000)
        XCTAssertEqual(stats.mean, 51_500)
        XCTAssertNil(SolveHistoryStats(Array(history.prefix(99))).ao100)
    }

    func testPenaltiesAndMissingResults() {
        let solves = [entry(0, 10_000), entry(1, 9_000, .plusTwo), entry(2, 12_000),
                      entry(3, 13_000), entry(4, 14_000, .dnf)]
        XCTAssertEqual(SolveHistoryStats(solves).ao5, 12_000)
        XCTAssertEqual(SolveHistoryStats(solves).mean, 11_500)
        XCTAssertEqual(SolveHistoryStats(solves + [entry(5, 9_000, .dnf)]).ao5, .infinity)
        XCTAssertNil(SolveHistoryStats(solves).ao12)
        XCTAssertEqual(SolveHistoryStats(solves).completed, 4)
    }

    func testTimedSolvePersistsAndReconstructionUpdatesTheSameEntry() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = SolveHistoryStore(folder: folder)
        XCTAssertNil(try store.load())
        let timed = entry(1, 14_040)
        var entries = try store.upsert(timed, in: [])
        entries = try store.upsert(entry(0, 12_000), in: entries)
        XCTAssertEqual(try SolveHistoryStore(folder: folder).load(), [entry(0, 12_000), timed])
        var reviewed = timed
        reviewed.hasReview = true
        reviewed.penalty = .plusTwo
        let updated = try store.upsert(reviewed, in: entries)
        XCTAssertEqual(updated.count, 2)
        XCTAssertEqual(try store.load()?.last, reviewed)
    }
}
