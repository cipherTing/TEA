import Foundation

/// Captures `XCTIssue` failures per HTTP action request so `continueAfterFailure = true`
/// keeps the runner alive without silently returning `HTTP 200 { ok: true }` on failed actions.
public final class XCTIssueCollector: @unchecked Sendable {
    private let lock = NSLock()
    private let maxIssuesPerScope: Int
    private var activeScopeId: UUID?
    private var issues: [String] = []

    public init(maxIssuesPerScope: Int = 10) {
        self.maxIssuesPerScope = max(1, maxIssuesPerScope)
    }

    public func beginScope() -> UUID {
        lock.lock()
        defer { lock.unlock() }
        let token = UUID()
        activeScopeId = token
        issues.removeAll(keepingCapacity: true)
        return token
    }

    public func record(summary: String) {
        let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        guard activeScopeId != nil, issues.count < maxIssuesPerScope else { return }
        issues.append(trimmed)
    }

    public func endScope(_ token: UUID) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        guard activeScopeId == token else { return [] }
        activeScopeId = nil
        let captured = issues
        issues.removeAll(keepingCapacity: true)
        return captured
    }
}

/// Strict FIFO async mutex that serializes overlapping `@MainActor` HTTP requests across `await`
/// suspension points so per-request `XCTIssueCollector` scopes never interleave or clobber each other.
public final class AsyncSerialGate: @unchecked Sendable {
    private let lock = NSLock()
    private var busy = false
    private var nextWaiterId: UInt64 = 1
    private var waiters: [(id: UInt64, continuation: CheckedContinuation<Void, Error>)] = []

    public init() {}

    public var isBusy: Bool {
        lock.withLock { busy }
    }

    public func acquire() async throws {
        try Task.checkCancellation()
        let acquiredImmediately: Bool = lock.withLock {
            if !busy {
                busy = true
                return true
            }
            return false
        }
        if acquiredImmediately { return }

        let waiterId: UInt64 = lock.withLock {
            let id = nextWaiterId
            nextWaiterId &+= 1
            return id
        }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                enum Action { case resumeOk, resumeCancelled, queued }
                let action: Action = lock.withLock {
                    if Task.isCancelled {
                        return .resumeCancelled
                    }
                    if !busy {
                        busy = true
                        return .resumeOk
                    }
                    waiters.append((id: waiterId, continuation: continuation))
                    return .queued
                }
                switch action {
                case .resumeOk:
                    continuation.resume()
                case .resumeCancelled:
                    continuation.resume(throwing: CancellationError())
                case .queued:
                    break
                }
            }
        } onCancel: {
            let cancelled: CheckedContinuation<Void, Error>? = lock.withLock {
                guard let idx = waiters.firstIndex(where: { $0.id == waiterId }) else {
                    return nil
                }
                return waiters.remove(at: idx).continuation
            }
            cancelled?.resume(throwing: CancellationError())
        }
    }

    public func release() {
        let next: CheckedContinuation<Void, Error>? = lock.withLock {
            if !waiters.isEmpty {
                return waiters.removeFirst().continuation
            }
            busy = false
            return nil
        }
        next?.resume()
    }

    public func withPermit<T>(_ operation: () async throws -> T) async throws -> T {
        try await acquire()
        defer { release() }
        try Task.checkCancellation()
        return try await operation()
    }
}
