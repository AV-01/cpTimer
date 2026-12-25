import Foundation
import XCTest
@testable import CubeVision

final class CoreRuntimeTests: XCTestCase {
    @MainActor
    func testBundledWorkerCreatesLegalScrambleInSecureLocalDocument() async throws {
        let runtime = try await CoreRuntime.make()
        let scramble = try await runtime.call("scramble")
        let moves = scramble.split(separator: " ")
        XCTAssertEqual(moves.count, 25)
        for (index, move) in moves.enumerated() {
            XCTAssertNotNil(move.range(of: "^[UDLRFB]['2]?$", options: .regularExpression))
            if index > 0 { XCTAssertNotEqual(move.first, moves[index - 1].first) }
        }
        let environment = try JSONSerialization.jsonObject(with: Data(try await runtime.call("__runtime").utf8)) as? [String: Any]
        XCTAssertEqual(environment?["secureContext"] as? Bool, true)
    }

    @MainActor
    func testWorkerResourcePolicyBlocksFetchWithoutUsingTheNetwork() async throws {
        let runtime = try await CoreRuntime.make(source: """
        globalThis.CubeCore = { async resourceBlocked() {
          try { await fetch('data:text/plain,offline-probe'); return false; }
          catch { return true; }
        }};
        """)
        let blocked = try await runtime.call("resourceBlocked")
        XCTAssertEqual(blocked, "true", "The worker must inherit the document's connect-src policy.")
        // A local data URL would work without CSP. This checks resource policy,
        // not airplane-mode behavior or physical-phone throughput.
    }

    @MainActor
    func testCancelInterruptsSynchronousSearchAndResetsWorkerState() async throws {
        let runtime = try await CoreRuntime.make(source: """
        let count = 0;
        globalThis.CubeCore = {
          advance() { return ++count; },
          search() { while (true) { count++; } }
        };
        """)
        let first = try await runtime.call("advance")
        XCTAssertEqual(first, "1")
        let blocked = Task { try await runtime.call("search") }
        try await Task.sleep(nanoseconds: 150_000_000)
        let start = ProcessInfo.processInfo.systemUptime
        try await runtime.cancel()
        do {
            _ = try await blocked.value
            XCTFail("Cancelling an executing search must not return a solution.")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        let reset = try await runtime.call("advance")
        XCTAssertEqual(reset, "1", "A cancelled worker must not leak old solve state into the next solve.")
        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - start, 3,
            "The foreground page must remain responsive while the worker searches.")
    }

    @MainActor
    func testWorkerExceptionDoesNotStrandLaterRequests() async throws {
        let runtime = try await CoreRuntime.make(source: """
        globalThis.CubeCore = {
          decode() { throw new Error('missing finish evidence'); },
          scramble() { return "R U R'"; }
        };
        """)
        do {
            _ = try await runtime.call("decode")
            XCTFail("A failed reconstruction cannot be reported as successful.")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("missing finish evidence"))
        }
        let next = try await runtime.call("scramble")
        XCTAssertEqual(next, "R U R'")
    }
}
