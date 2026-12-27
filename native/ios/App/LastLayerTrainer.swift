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

/// Pure Swift 3x3 facelet simulator (URFDLB face order, row-major 0..53) used to
/// render mathematically exact OLL/PLL top-view diagrams from each algorithm.
enum LastLayerCube {
    static let solved: [Character] = Array("UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB")

    private static func cycle(_ s: inout [Character], _ a: Int, _ b: Int, _ c: Int, _ d: Int) {
        let tmp = s[d]; s[d] = s[c]; s[c] = s[b]; s[b] = s[a]; s[a] = tmp
    }

    private static func rotateFaceCW(_ s: inout [Character], _ offset: Int) {
        cycle(&s, offset + 0, offset + 2, offset + 8, offset + 6)
        cycle(&s, offset + 1, offset + 5, offset + 7, offset + 3)
    }

    private static func rotateFaceCCW(_ s: inout [Character], _ offset: Int) {
        rotateFaceCW(&s, offset); rotateFaceCW(&s, offset); rotateFaceCW(&s, offset)
    }

    private static func turnU(_ s: inout [Character]) {
        rotateFaceCW(&s, 0)
        cycle(&s, 18, 36, 45, 9)
        cycle(&s, 19, 37, 46, 10)
        cycle(&s, 20, 38, 47, 11)
    }

    private static func turnD(_ s: inout [Character]) {
        rotateFaceCW(&s, 27)
        cycle(&s, 24, 15, 51, 42)
        cycle(&s, 25, 16, 52, 43)
        cycle(&s, 26, 17, 53, 44)
    }

    private static func turnR(_ s: inout [Character]) {
        rotateFaceCW(&s, 9)
        cycle(&s, 2, 51, 29, 20)
        cycle(&s, 5, 48, 32, 23)
        cycle(&s, 8, 45, 35, 26)
    }

    private static func turnL(_ s: inout [Character]) {
        rotateFaceCW(&s, 36)
        cycle(&s, 0, 18, 27, 53)
        cycle(&s, 3, 21, 30, 50)
        cycle(&s, 6, 24, 33, 47)
    }

    private static func turnF(_ s: inout [Character]) {
        rotateFaceCW(&s, 18)
        cycle(&s, 6, 9, 29, 44)
        cycle(&s, 7, 12, 28, 41)
        cycle(&s, 8, 15, 27, 38)
    }

    private static func turnB(_ s: inout [Character]) {
        rotateFaceCW(&s, 45)
        cycle(&s, 2, 36, 33, 17)
        cycle(&s, 1, 39, 34, 14)
        cycle(&s, 0, 42, 35, 11)
    }

    private static func turnM(_ s: inout [Character]) {
        // M follows L direction (front -> down -> back -> up).
        cycle(&s, 1, 19, 28, 52)
        cycle(&s, 4, 22, 31, 49)
        cycle(&s, 7, 25, 34, 46)
    }

    private static func turnE(_ s: inout [Character]) {
        // E follows D direction (front -> right -> back -> left).
        cycle(&s, 21, 12, 48, 39)
        cycle(&s, 22, 13, 49, 40)
        cycle(&s, 23, 14, 50, 41)
    }

    private static func turnS(_ s: inout [Character]) {
        // S follows F direction (up -> right -> down -> left).
        cycle(&s, 3, 10, 32, 43)
        cycle(&s, 4, 13, 31, 40)
        cycle(&s, 5, 16, 30, 37)
    }

    private static func applyQuarter(_ s: inout [Character], _ family: String) {
        switch family {
        case "U": turnU(&s)
        case "D": turnD(&s)
        case "R": turnR(&s)
        case "L": turnL(&s)
        case "F": turnF(&s)
        case "B": turnB(&s)
        case "M": turnM(&s)
        case "E": turnE(&s)
        case "S": turnS(&s)
        case "r", "Rw":
            turnR(&s); turnM(&s); turnM(&s); turnM(&s)
        case "l", "Lw":
            turnL(&s); turnM(&s)
        case "u", "Uw":
            turnU(&s); turnE(&s); turnE(&s); turnE(&s)
        case "d", "Dw":
            turnD(&s); turnE(&s)
        case "f", "Fw":
            turnF(&s); turnS(&s)
        case "b", "Bw":
            turnB(&s); turnS(&s); turnS(&s); turnS(&s)
        case "x":
            turnR(&s)
            turnM(&s); turnM(&s); turnM(&s)
            turnL(&s); turnL(&s); turnL(&s)
        case "y":
            turnU(&s)
            turnE(&s); turnE(&s); turnE(&s)
            turnD(&s); turnD(&s); turnD(&s)
        case "z":
            turnF(&s)
            turnS(&s)
            turnB(&s); turnB(&s); turnB(&s)
        default: break
        }
    }

    static func apply(_ alg: String, to initial: [Character] = solved) -> [Character] {
        var state = initial
        for raw in alg.split(whereSeparator: \.isWhitespace) {
            let token = String(raw)
            let count: Int
            let family: String
            if token.hasSuffix("2") {
                count = 2; family = String(token.dropLast())
            } else if token.hasSuffix("'") {
                count = 3; family = String(token.dropLast())
            } else {
                count = 1; family = token
            }
            for _ in 0..<count { applyQuarter(&state, family) }
        }
        return state
    }

    /// Returns the facelet state produced by applying inverse(alg) to a solved cube,
    /// keeping the original D-face yellow/cross orientation (normalised by U center).
    static func caseFacelets(for alg: String) -> [Character] {
        let raw = apply(LastLayerCatalog.invertAlg(alg))
        return raw
    }

    static func isSolved(_ state: [Character]) -> Bool {
        for face in 0..<6 {
            let center = state[face * 9 + 4]
            for i in 0..<9 where state[face * 9 + i] != center { return false }
        }
        return true
    }

    static func isOllSolved(_ state: [Character]) -> Bool {
        let top = state[4]
        return (0..<9).allSatisfy { state[$0] == top }
    }
}
