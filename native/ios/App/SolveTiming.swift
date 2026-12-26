import Foundation

/// Camera presentation times are absolute seconds. Persisted solve times are
/// milliseconds relative to the confirmed lift, not recognition completion.
struct SolveTiming: Sendable {
    let recordingStart: Double
    private(set) var solveStart: Double?

    enum TimingError: Error, LocalizedError {
        case missedStart, invalidStop, notStarted

        var errorDescription: String? {
            switch self {
            case .missedStart: return "The hand lift was not captured. Place both hands down to try again."
            case .invalidStop: return "The detected stop is outside this recording's solve window."
            case .notStarted: return "The recording has not received a solve start."
            }
        }
    }

    init(recordingStart: Double, armed: Bool = false) {
        self.recordingStart = recordingStart
        solveStart = armed ? nil : recordingStart
    }

    mutating func activate(at timestamp: Double, now: Double) throws {
        guard solveStart == nil, timestamp.isFinite, now.isFinite,
              timestamp >= recordingStart, timestamp <= now else {
            throw TimingError.missedStart
        }
        solveStart = timestamp
    }

    func milliseconds(at timestamp: Double) -> Double {
        (timestamp - (solveStart ?? recordingStart)) * 1_000
    }

    /// The normal 250 ms missing-frame threshold is too coarse for a detected
    /// lift. Always repair the short recognition gap, merging any existing holes.
    static func repairIntervals(_ ranges: [[Double]], initialEndMs: Double?) -> [[Double]] {
        guard let end = initialEndMs, end > 0 else { return ranges }
        var result: [[Double]] = [[0, end]]
        for range in ranges {
            if range[0] <= result[result.count - 1][1] {
                result[result.count - 1][1] = max(result[result.count - 1][1], range[1])
            } else {
                result.append(range)
            }
        }
        return result
    }

    func stopMilliseconds(at timestamp: Double, now: Double) throws -> Double {
        guard let solveStart else { throw TimingError.notStarted }
        guard timestamp.isFinite, now.isFinite, timestamp >= solveStart, timestamp <= now else {
            throw TimingError.invalidStop
        }
        return milliseconds(at: timestamp)
    }
}
