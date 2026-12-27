import Foundation

enum LastLayerSet: String, CaseIterable, Codable, Identifiable {
    case pll
    case oll

    var id: String { rawValue }
    var title: String { rawValue.uppercased() }
}

enum LastLayerStatus: String, Codable {
    case unseen
    case learning
    case learned
}

struct LastLayerCase: Identifiable, Equatable {
    let id: String
    let set: LastLayerSet
    let name: String
    let nickname: String?
    let group: String
    let alg: String

    var displayName: String {
        if let nickname, !nickname.isEmpty { return "\(name) (\(nickname))" }
        return name
    }

    var setup: String {
        LastLayerCatalog.invertAlg(alg)
    }
}

struct LastLayerObservation: Codable, Equatable {
    enum Source: String, Codable { case solve, drill }

    let caseId: String
    let durationMs: Double
    let date: Date
    let source: Source
    var moveCount: Int?
}

struct LastLayerPersistedState: Codable, Equatable {
    var statuses: [String: LastLayerStatus] = [:]
    var drills: [LastLayerObservation] = []
}

struct LastLayerCaseStats: Equatable {
    let caseDef: LastLayerCase
    let solveCount: Int
    let drillCount: Int
    let totalCount: Int
    let avgMs: Double?
    let bestMs: Double?
    let lastMs: Double?
    let lastSeen: Date?
    let status: LastLayerStatus

    var needsWorkScore: Double {
        var score = 0.0
        switch status {
        case .learning: score += 100
        case .unseen: score += solveCount > 0 ? 40 : 10
        case .learned: break
        }
        if let avgMs { score += min(avgMs / 1_000.0, 20.0) }
        if totalCount == 0 { score += 5 }
        return score
    }
}

enum LastLayerCatalog {
    static let ollAlgs: [String] = [
        "R U2 R2 F R F' U2 R' F R F'",
        "F R U R' U' F' f R U R' U' f'",
        "f R U R' U' f' U' F R U R' U' F'",
        "f R U R' U' f' U F R U R' U' F'",
        "r' U2 R U R' U r",
        "r U2 R' U' R U' r'",
        "r U R' U R U2 r'",
        "l' U' L U' L' U2 l",
        "R U R' U' R' F R2 U R' U' F'",
        "R U R' U R' F R F' R U2 R'",
        "r U R' U R' F R F' R U2 r'",
        "M' R' U' R U' R' U2 R U' R r'",
        "F U R U' R2 F' R U R U' R'",
        "R' F R U R' F' R F U' F'",
        "l' U' l L' U' L U l' U l",
        "r U r' R U R' U' r U' r'",
        "F R' F' R2 r' U R U' R' U' M'",
        "r U R' U R U2 r2 U' R U' R' U2 r",
        "r' R U R U R' U' M' R' F R F'",
        "r U R' U' M2 U R U' R' U' M'",
        "R U2 R' U' R U R' U' R U' R'",
        "R U2 R2 U' R2 U' R2 U2 R",
        "R2 D' R U2 R' D R U2 R",
        "r U R' U' r' F R F'",
        "F' r U R' U' r' F R",
        "R U2 R' U' R U' R'",
        "R U R' U R U2 R'",
        "r U R' U' r' R U R U' R'",
        "R U R' U' R U' R' F' U' F R U R'",
        "F R' F R2 U' R' U' R U R' F2",
        "R' U' F U R U' R' F' R",
        "L U F' U' L' U L F L'",
        "R U R' U' R' F R F'",
        "R U R2 U' R' F R U R U' F'",
        "R U2 R2 F R F' R U2 R'",
        "L' U' L U' L' U L U L F' L' F",
        "F R' F' R U R U' R'",
        "R U R' U R U' R' U' R' F R F'",
        "L F' L' U' L U F U' L'",
        "R' F R U R' U' F' U R",
        "R U R' U R U2 R' F R U R' U' F'",
        "R' U' R U' R' U2 R F R U R' U' F'",
        "F' U' L' U L F",
        "F U R U' R' F'",
        "F R U R' U' F'",
        "R' U' R' F R F' U R",
        "R' U' R' F R F' R' F R F' U R",
        "F R U R' U' R U R' U' F'",
        "r U' r2 U r2 U r2 U' r",
        "r' U r2 U' r2 U' r2 U r'",
        "F U R U' R' U R U' R' F'",
        "R U R' U R U' B U' B' R'",
        "l' U2 L U L' U' L U L' U l",
        "r U2 R' U' R U R' U' R U' r'",
        "R' F R U R U' R2 F' R2 U' R' U R U R'",
        "r' U' r U' R' U R U' R' U R r' U r",
        "R U R' U' M' U R U' r'",
    ]

    static let ollGroups: [(String, [Int])] = [
        ("Cross", [21, 22, 23, 24, 25, 26, 27]),
        ("Dot", [1, 2, 3, 4, 17, 18, 19, 20]),
        ("Line", [51, 52, 55, 56]),
        ("Small L", [47, 48, 49, 50, 53, 54]),
        ("T shape", [33, 45]),
        ("P shape", [31, 32, 43, 44]),
        ("C shape", [34, 46]),
        ("W shape", [36, 38]),
        ("Square", [5, 6]),
        ("Small lightning", [7, 8, 11, 12]),
        ("Big lightning", [39, 40]),
        ("Fish", [9, 10, 35, 37]),
        ("Knight move", [13, 14, 15, 16]),
        ("Awkward", [29, 30, 41, 42]),
        ("Corners oriented", [28, 57]),
    ]

    static let ollNicknames: [Int: String] = [
        21: "H", 22: "Pi", 23: "Headlights", 24: "Chameleon", 25: "Bowtie",
        26: "Anti-Sune", 27: "Sune", 33: "Key", 44: "P", 45: "T", 57: "H (corners)",
    ]

    static let pllAlgs: [String: String] = [
        "Aa": "x R' U R' D2 R U' R' D2 R2 x'",
        "Ab": "x R2 D2 R U R' D2 R U' R x'",
        "E": "x' R U' R' D R U R' D' R U R' D R U' R' D' x",
        "F": "R' U' F' R U R' U' R' F R2 U' R' U' R U R' U R",
        "Ga": "R2 U R' U R' U' R U' R2 U' D R' U R D'",
        "Gb": "R' U' R U D' R2 U R' U R U' R U' R2 D",
        "Gc": "R2 U' R U' R U R' U R2 U D' R U' R' D",
        "Gd": "R U R' U' D R2 U' R U' R' U R' U R2 D'",
        "H": "M2 U M2 U2 M2 U M2",
        "Ja": "x R2 F R F' R U2 r' U r U2 x'",
        "Jb": "R U R' F' R U R' U' R' F R2 U' R'",
        "Na": "R U R' U R U R' F' R U R' U' R' F R2 U' R' U2 R U' R'",
        "Nb": "R' U R U' R' F' U' F R U R' F R' F' R U' R",
        "Ra": "R U' R' U' R U R D R' U' R D' R' U2 R'",
        "Rb": "R2 F R U R U' R' F' R U2 R' U2 R",
        "T": "R U R' U' R' F R2 U' R' U' R U R' F'",
        "Ua": "M2 U M U2 M' U M2",
        "Ub": "M2 U' M U2 M' U' M2",
        "V": "R' U R' U' y R' F' R2 U' R' U R' F R F",
        "Y": "F R U' R' U' R U R' F' R U R' U' R' F R F'",
        "Z": "M' U M2 U M2 U M' U2 M2",
    ]

    static let pllGroups: [(String, [String])] = [
        ("Edges only", ["Ua", "Ub", "H", "Z"]),
        ("Corners only", ["Aa", "Ab", "E"]),
        ("Adjacent swap", ["T", "F", "Ja", "Jb", "Ra", "Rb", "Ga", "Gb", "Gc", "Gd"]),
        ("Diagonal swap", ["Y", "V", "Na", "Nb"]),
    ]

    static let cases: [LastLayerCase] = {
        let plls = pllGroups.flatMap { group, names in
            names.compactMap { name -> LastLayerCase? in
                guard let alg = pllAlgs[name] else { return nil }
                return LastLayerCase(id: "pll-\(name)", set: .pll, name: "\(name)-perm",
                                     nickname: nil, group: group, alg: alg)
            }
        }
        let olls = ollGroups.flatMap { group, numbers in
            numbers.compactMap { number -> LastLayerCase? in
                guard number >= 1, number <= ollAlgs.count else { return nil }
                return LastLayerCase(id: "oll-\(number)", set: .oll, name: "OLL \(number)",
                                     nickname: ollNicknames[number], group: group, alg: ollAlgs[number - 1])
            }
        }
        return plls + olls
    }()

    private static let byId = Dictionary(uniqueKeysWithValues: cases.map { ($0.id, $0) })

    static func cases(in set: LastLayerSet) -> [LastLayerCase] {
        cases.filter { $0.set == set }
    }

    static func caseById(_ id: String) -> LastLayerCase? {
        byId[id]
    }

    static func normalizeCaseId(label: String, caseName: String?) -> String? {
        guard let raw = caseName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        let lowerLabel = label.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let lowerRaw = raw.lowercased()
        if lowerRaw.contains("skip") { return nil }

        if lowerLabel == "OLL" {
            let digits = raw
                .replacingOccurrences(of: "OLL", with: "", options: .caseInsensitive)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let number = Int(digits), (1...57).contains(number) {
                return "oll-\(number)"
            }
            return nil
        }

        if lowerLabel == "PLL" {
            var cleaned = raw.replacingOccurrences(of: "PLL", with: "", options: .caseInsensitive)
            cleaned = cleaned.replacingOccurrences(of: "-perm", with: "", options: .caseInsensitive)
            cleaned = cleaned.replacingOccurrences(of: "perm", with: "", options: .caseInsensitive)
            cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = "pll-\(cleaned)"
            if byId[id] != nil { return id }
            if let match = pllAlgs.keys.first(where: { $0.caseInsensitiveCompare(cleaned) == .orderedSame }) {
                return "pll-\(match)"
            }
            return nil
        }

        return nil
    }

    static func invertAlg(_ alg: String) -> String {
        alg.split(whereSeparator: \.isWhitespace).reversed().map { raw in
            let token = String(raw)
            if token.hasSuffix("'") {
                return String(token.dropLast())
            } else if token.hasSuffix("2") {
                return token
            } else {
                return token + "'"
            }
        }.joined(separator: " ")
    }

    static func summarize(set: LastLayerSet,
                          observations: [LastLayerObservation],
                          statuses: [String: LastLayerStatus]) -> [LastLayerCaseStats] {
        var grouped: [String: [LastLayerObservation]] = [:]
        for obs in observations { grouped[obs.caseId, default: []].append(obs) }
        return cases(in: set).map { def in
            let items = grouped[def.id] ?? []
            let solves = items.filter { $0.source == .solve }
            let drills = items.filter { $0.source == .drill }
            let valid = items.map(\.durationMs).filter { $0.isFinite && $0 > 0 }
            let avgMs = valid.isEmpty ? nil : valid.reduce(0, +) / Double(valid.count)
            let bestMs = valid.min()
            let latest = items.max { $0.date < $1.date }
            let status = statuses[def.id] ?? .unseen
            return LastLayerCaseStats(caseDef: def,
                                      solveCount: solves.count,
                                      drillCount: drills.count,
                                      totalCount: items.count,
                                      avgMs: avgMs,
                                      bestMs: bestMs,
                                      lastMs: latest?.durationMs,
                                      lastSeen: latest?.date,
                                      status: status)
        }
    }

    static func rankedWeak(from stats: [LastLayerCaseStats]) -> [LastLayerCaseStats] {
        stats
            .filter { $0.status == .learning || $0.totalCount > 0 && $0.status != .learned }
            .sorted {
                if $0.needsWorkScore != $1.needsWorkScore { return $0.needsWorkScore > $1.needsWorkScore }
                return $0.caseDef.name < $1.caseDef.name
            }
    }
}

struct LastLayerTrainerStore {
    let folder: URL

    private var index: URL { folder.appendingPathComponent("ll-trainer.json") }

    func load() throws -> LastLayerPersistedState {
        guard FileManager.default.fileExists(atPath: index.path) else {
            return LastLayerPersistedState()
        }
        return try JSONDecoder().decode(LastLayerPersistedState.self, from: Data(contentsOf: index))
    }

    func save(_ state: LastLayerPersistedState) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try JSONEncoder().encode(state).write(to: index, options: .atomic)
    }
}
