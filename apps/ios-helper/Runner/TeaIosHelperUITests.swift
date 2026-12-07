import Foundation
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

    override func setUpWithError() throws {
        continueAfterFailure = true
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
        let driver = XCTestDriver()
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
