import Foundation

struct SolveHistoryEntry: Codable, Identifiable, Equatable {
    enum Penalty: String, Codable { case ok = "OK", plusTwo = "+2", dnf = "DNF" }

    let videoName: String
    let scramble: String
    let date: Date
    let timeMs: Double
    var penalty: Penalty = .ok
    var hasReview = false

    var id: String { videoName }
    var effectiveMs: Double {
        switch penalty {
        case .ok: timeMs
        case .plusTwo: timeMs + 2_000
        case .dnf: .infinity
        }
    }
}

struct SolveHistoryStats {
    let count: Int
    let completed: Int
    let best: Double?
    let mean: Double?
    let ao5: Double?
    let ao12: Double?
    let ao100: Double?

    init(_ entries: [SolveHistoryEntry]) {
        let times = entries.map(\.effectiveMs)
        let valid = times.filter(\.isFinite)
        count = times.count
        completed = valid.count
        best = valid.min()
        mean = valid.isEmpty ? nil : valid.reduce(0, +) / Double(valid.count)
        ao5 = Self.average(times, over: 5)
        ao12 = Self.average(times, over: 12)
        ao100 = Self.average(times, over: 100)
    }

    private static func average(_ times: [Double], over size: Int) -> Double? {
        guard times.count >= size else { return nil }
        let trim = (size + 19) / 20
        let counted = times.suffix(size).sorted().dropFirst(trim).dropLast(trim)
        return counted.reduce(0, +) / Double(counted.count)
    }
}

struct SolveHistoryStore {
    let folder: URL

    private var index: URL { folder.appendingPathComponent("solve-history.json") }

    func load() throws -> [SolveHistoryEntry]? {
        guard FileManager.default.fileExists(atPath: index.path) else { return nil }
        let entries = try JSONDecoder().decode([SolveHistoryEntry].self, from: Data(contentsOf: index))
        return sorted(entries)
    }

    func save(_ entries: [SolveHistoryEntry]) throws {
        try JSONEncoder().encode(sorted(entries)).write(to: index, options: .atomic)
    }

    func upsert(_ entry: SolveHistoryEntry, in entries: [SolveHistoryEntry]) throws -> [SolveHistoryEntry] {
        let updated = sorted(entries.filter { $0.id != entry.id } + [entry])
        try save(updated)
        return updated
    }

    private func sorted(_ entries: [SolveHistoryEntry]) -> [SolveHistoryEntry] {
        entries.sorted { ($0.date, $0.id) < ($1.date, $1.id) }
    }
}
