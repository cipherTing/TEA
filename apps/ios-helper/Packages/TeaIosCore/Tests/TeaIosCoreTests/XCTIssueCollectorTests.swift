import XCTest
@testable import TeaIosCore

final class XCTIssueCollectorTests: XCTestCase {
    func testScopedCaptureIsolatesRequestIssuesAndSurfacesFailure() {
        let collector = XCTIssueCollector()

        // Records outside any active scope are ignored safely.
        collector.record(summary: "stray background issue")

        let scope1 = collector.beginScope()
        collector.record(summary: "   ")
        collector.record(summary: "Failed to synthesize event: target not hittable")
        collector.record(summary: "Failed to scroll to visible")
        let captured1 = collector.endScope(scope1)
        XCTAssertEqual(captured1, [
            "Failed to synthesize event: target not hittable",
            "Failed to scroll to visible",
        ])

        // Re-ending an already-closed scope returns empty and records outside scope stay ignored.
        XCTAssertEqual(collector.endScope(scope1), [])
        collector.record(summary: "post-scope issue")

        // Scope enforces cap of 10 issues per request and isolates from prior scopes.
        let scope2 = collector.beginScope()
        for i in 1...15 {
            collector.record(summary: "Issue #\(i)")
        }
        let captured2 = collector.endScope(scope2)
        XCTAssertEqual(captured2.count, 10)
        XCTAssertEqual(captured2.first, "Issue #1")
        XCTAssertEqual(captured2.last, "Issue #10")

        // Mismatched scope token does not clear or leak an active scope.
        let scope3 = collector.beginScope()
        collector.record(summary: "Active failure")
        XCTAssertEqual(collector.endScope(scope2), [])
        XCTAssertEqual(collector.endScope(scope3), ["Active failure"])
    }

    func testAsyncSerialGateExecutesOverlappingOperationsStrictlyInFifoOrder() async throws {
        let gate = AsyncSerialGate()
        let state = GateAuditState()

        async let first: Int = gate.withPermit {
            await state.enter(1)
            try await Task.sleep(nanoseconds: 40_000_000)
            await state.leave(1)
            return 1
        }
        try await Task.sleep(nanoseconds: 5_000_000)

        async let second: Int = gate.withPermit {
            await state.enter(2)
            try await Task.sleep(nanoseconds: 15_000_000)
            await state.leave(2)
            return 2
        }
        try await Task.sleep(nanoseconds: 5_000_000)

        async let third: Int = gate.withPermit {
            await state.enter(3)
            await state.leave(3)
            return 3
        }

        let results = try await [first, second, third]
        XCTAssertEqual(results, [1, 2, 3])
        let snapshot = await state.snapshot()
        XCTAssertEqual(snapshot.events, ["enter-1", "leave-1", "enter-2", "leave-2", "enter-3", "leave-3"])
        XCTAssertEqual(snapshot.maxConcurrent, 1)

        struct SampleError: Error {}
        do {
            _ = try await gate.withPermit { () async throws -> Int in
                throw SampleError()
            }
            XCTFail("Expected SampleError")
        } catch is SampleError {
            // Expected
        }
        let afterThrow = try await gate.withPermit { 42 }
        XCTAssertEqual(afterThrow, 42)
    }

    func testAsyncSerialGateSkipsOperationWhenWaiterIsCancelled() async throws {
        let gate = AsyncSerialGate()
        let state = GateAuditState()

        let holder = Task {
            try await gate.withPermit {
                await state.enter(1)
                try await Task.sleep(nanoseconds: 80_000_000)
                await state.leave(1)
            }
        }
        try await Task.sleep(nanoseconds: 15_000_000)

        let cancelledWaiter = Task {
            try await gate.withPermit {
                await state.enter(2)
                await state.leave(2)
            }
        }
        try await Task.sleep(nanoseconds: 10_000_000)
        cancelledWaiter.cancel()

        try await holder.value
        do {
            try await cancelledWaiter.value
            XCTFail("Expected CancellationError for cancelled gate waiter")
        } catch is CancellationError {
            // Expected
        }
        let snapshot = await state.snapshot()
        XCTAssertEqual(snapshot.events, ["enter-1", "leave-1"])
    }
}

private actor GateAuditState {
    private var active = 0
    private var maxConcurrent = 0
    private var events: [String] = []

    func enter(_ id: Int) {
        active += 1
        maxConcurrent = max(maxConcurrent, active)
        events.append("enter-\(id)")
    }

    func leave(_ id: Int) {
        events.append("leave-\(id)")
        active -= 1
    }

    func snapshot() -> (events: [String], maxConcurrent: Int) {
        (events, maxConcurrent)
    }
}
