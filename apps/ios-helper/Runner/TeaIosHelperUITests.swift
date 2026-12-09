import Foundation
import ObjectiveC.runtime
import TeaIosCore
import XCTest

@objc(TeaIosHelperUITests)
@MainActor
final class TeaIosHelperUITests: XCTestCase {
    private final class ExitSignal: @unchecked Sendable {
        private let lock = NSLock()
        private var flagged = false

        var isSignaled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return flagged
        }

        func signal() {
            lock.lock()
            flagged = true
            lock.unlock()
        }
    }

    private let issueCollector = XCTIssueCollector()

    override func setUpWithError() throws {
        continueAfterFailure = true
        disableControlHaltIfSupported()
    }

    override func record(_ issue: XCTIssue) {
        let summary = issue.compactDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = issue.detailedDescription?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let message = summary.isEmpty ? fallback : summary
        if !message.isEmpty {
            issueCollector.record(summary: message)
            NSLog("[TeaIosHelper] Captured XCTIssue: %@", message)
        }
        // Intentionally do not forward to `super.record(issue)` so the long-lived runner stays alive;
        // per-request `XCTIssueCollector` scopes convert captured issues into structured HTTP errors.
    }

    private func disableControlHaltIfSupported() {
        let sel = NSSelectorFromString("setShouldHaltWhenReceivesControl:")
        guard responds(to: sel),
              let method = class_getInstanceMethod(type(of: self), sel)
        else {
            return
        }
        typealias SetBoolFn = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        let imp = unsafeBitCast(method_getImplementation(method), to: SetBoolFn.self)
        imp(self, sel, ObjCBool(false))
    }

    func testRunner() throws {
        let env = ProcessInfo.processInfo.environment
        let portString = env["TEA_HELPER_PORT"] ?? env["TEST_RUNNER_TEA_HELPER_PORT"]
        let port: UInt16
        if let portString, let parsed = UInt16(portString.trimmingCharacters(in: .whitespacesAndNewlines)), parsed > 0 {
            port = parsed
        } else {
            port = 18889
        }
        let token = env["TEA_HELPER_TOKEN"] ?? env["TEST_RUNNER_TEA_HELPER_TOKEN"]

        let exitSignal = ExitSignal()
        let driver = XCTestDriver(issueCollector: issueCollector)
        driver.setLandingHandler {
            // Allow the HTTP /landing response write to flush before shutting down the runner loop.
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.05) {
                exitSignal.signal()
            }
        }

        let server = LoopbackHttpServer(port: port, token: token) { request, activeServer in
            try await driver.handle(request, server: activeServer)
        }

        try server.start()
        defer { server.stop() }

        while !exitSignal.isSignaled {
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }
    }
}
