import Foundation
import TeaIosCore
import XCTest

@MainActor
internal final class XCTestDriver {
    private static let textInputTypingSpeed: UInt = 30

    private let issueCollector: XCTIssueCollector
    private let serialGate = AsyncSerialGate()
    private let eventBuffer = TransientEventBuffer()
    private let snapshotEngine: SnapshotEngine
    private let observer: AppAndAlertObserver
    private let mediaAndSystem = DeviceMediaAndSystem()

    private var onLandingCallback: (@Sendable () -> Void)?

    init(issueCollector: XCTIssueCollector = XCTIssueCollector()) {
        self.issueCollector = issueCollector
        let engine = SnapshotEngine()
        self.snapshotEngine = engine
        self.observer = AppAndAlertObserver(snapshotEngine: engine)
    }

    func setLandingHandler(_ callback: @escaping @Sendable () -> Void) {
        self.onLandingCallback = callback
    }

    // MARK: - HTTP Router

    func handle(_ request: HttpRequest) async throws -> HttpResponse {
        if request.method == "GET" && request.path == "/ping" {
            let metrics = try observer.readScreenMetrics(allowSpringboardFallback: !serialGate.isBusy)
            let ping = PingResponse(
                width_pt: metrics.widthPt,
                height_pt: metrics.heightPt,
                scale: metrics.scale,
                rotation: metrics.rotation,
                nowEpochMs: currentEpochMs()
            )
            return try HttpResponse.json(ping)
        }

        return try await serialGate.withPermit {
            try await handleSerialized(request)
        }
    }

    private func handleSerialized(_ request: HttpRequest) async throws -> HttpResponse {
        switch (request.method, request.path) {
        case ("GET", "/accessibility_ready"):
            let appId = normalizedBundleId(request.query("app_id"))
            let readiness = try withIssueCapture("accessibility_ready") {
                try observer.checkAccessibilityReadiness(targetBundleId: appId)
            }
            return try HttpResponse.json(readiness)

        case ("GET", "/tree"):
            let systemFlag = request.query("system").map {
                $0 == "1" || $0.caseInsensitiveCompare("true") == .orderedSame
            } ?? false
            let targetApp = normalizedBundleId(request.query("target_app"))
            let (text, activeApp) = try await withIssueCapture("tree") {
                let ctx = try await observer.captureSnapshotContext(
                    includeSystem: systemFlag,
                    targetBundleId: targetApp
                )
                recordObservations(from: ctx)
                let selected = CompactTreeFormatter.selectWindows(ctx.windows, includeSystem: systemFlag)
                let formatted = CompactTreeFormatter.format(
                    windows: selected,
                    screenWidthPt: ctx.metrics.widthPt,
                    screenHeightPt: ctx.metrics.heightPt,
                    scale: ctx.metrics.scale,
                    rotation: ctx.metrics.rotation,
                    collapseOffscreen: true,
                    truncation: ctx.truncation
                )
                return (formatted, ctx.activeBundleId)
            }
            return HttpResponse.plainText(
                text,
                extraHeaders: SnapshotPolicy.treeHeaders(activeApp: activeApp)
            )

        case ("POST", "/find_elements"):
            let req = try decodeBody(FindElementsRequest.self, from: request.body)
            var effectiveSelector = req.selector
            effectiveSelector.include_system_ui = req.include_system_ui || req.selector.include_system_ui
            let limit = min(100, max(1, req.limit ?? 20))
            let targetApp = normalizedBundleId(req.target_app)
            let text = try await withIssueCapture("find_elements") {
                let ctx = try await observer.captureSnapshotContext(
                    includeSystem: effectiveSelector.include_system_ui,
                    targetBundleId: targetApp
                )
                recordObservations(from: ctx)
                let outcome = SelectorMatcher.match(
                    selector: effectiveSelector,
                    windows: ctx.windows,
                    scale: ctx.metrics.scale,
                    screenWidthPx: ctx.metrics.widthPx,
                    screenHeightPx: ctx.metrics.heightPx
                )
                let matches: [MatchedNode]
                switch outcome {
                case .matched(let single):
                    matches = [single]
                case .ambiguous(let all, _):
                    matches = Array(all.prefix(limit))
                case .indexOutOfRange(_, _, _, let message):
                    throw HelperCommandError(code: .elementIndexOutOfRange, message: message)
                case .notFound:
                    return ""
                case .invalidSelector(let message):
                    throw HelperCommandError(code: .invalidSelector, message: message)
                }
                return CompactTreeFormatter.formatMatches(
                    matches,
                    screenWidthPx: ctx.metrics.widthPx,
                    screenHeightPx: ctx.metrics.heightPx,
                    rotation: ctx.metrics.rotation
                )
            }
            return HttpResponse.plainText(text)

        case ("POST", "/click_element"):
            let req = try decodeBody(ClickElementRequest.self, from: request.body)
            let targetApp = normalizedBundleId(req.target_app)
            let response = try await withIssueCapture("click_element") {
                try await clickElement(
                    selector: req.selector,
                    timeoutMs: req.timeout_ms,
                    durationMs: nil,
                    targetBundleId: targetApp
                )
            }
            return try HttpResponse.json(response)

        case ("POST", "/long_press_element"):
            let req = try decodeBody(LongPressElementRequest.self, from: request.body)
            let durationMs = min(10_000, max(200, req.duration_ms ?? 700))
            let targetApp = normalizedBundleId(req.target_app)
            let response = try await withIssueCapture("long_press_element") {
                try await clickElement(
                    selector: req.selector,
                    timeoutMs: req.timeout_ms,
                    durationMs: durationMs,
                    targetBundleId: targetApp
                )
            }
            return try HttpResponse.json(response)

        case ("POST", "/click_screen"):
            let req = try decodeBody(ClickScreenRequest.self, from: request.body)
            let response = try await withIssueCapture("click_screen") {
                try await clickScreen(req)
            }
            return try HttpResponse.json(response)

        case ("POST", "/swipe"):
            let req = try decodeBody(SwipeRequest.self, from: request.body)
            let response = try await withIssueCapture("swipe") {
                try await swipe(req)
            }
            return try HttpResponse.json(response)

        case ("POST", "/text"):
            let req = try decodeBody(SetTextRequest.self, from: request.body)
            let response = try withIssueCapture("text", issueErrorCode: .setTextFailed) {
                try setText(req)
            }
            return try HttpResponse.json(response)

        case ("POST", "/key"):
            let req = try decodeBody(KeyPressRequest.self, from: request.body)
            let response = try await withIssueCapture("key", issueErrorCode: .keyFailed) {
                try await pressKey(req)
            }
            return try HttpResponse.json(response)

        case ("GET", "/state"):
            let state = try withIssueCapture("state") {
                try pollState()
            }
            return try HttpResponse.json(state)

        case ("POST", "/wait_transient"):
            let req = try decodeBody(WaitTransientRequest.self, from: request.body)
            let result = try await withIssueCapture("wait_transient") {
                try await waitTransient(req)
            }
            return try HttpResponse.json(result)

        case ("GET", "/screenshot"):
            let quality = try SnapshotPolicy.parseScreenshotQuality(query: request.query("quality"))
            let captured = try withIssueCapture("screenshot", issueErrorCode: .screenshotFailed) {
                try mediaAndSystem.captureScreenshot(quality: quality)
            }
            return HttpResponse.jpeg(captured.data, widthPx: captured.widthPx, heightPx: captured.heightPx)

        case ("POST", "/clipboard"):
            let req = try decodeBody(SetClipboardRequest.self, from: request.body)
            let response = try withIssueCapture("clipboard", issueErrorCode: .clipboardFailed) {
                try mediaAndSystem.setClipboard(text: req.text)
            }
            return try HttpResponse.json(response)

        case ("POST", "/open_url"):
            let req = try decodeBody(OpenUrlRequest.self, from: request.body)
            let response = try withIssueCapture("open_url") {
                try observer.ensureDeviceUnlocked()
                return try mediaAndSystem.openUrl(req.url)
            }
            return try HttpResponse.json(response)

        case ("POST", "/terminate_app"):
            let req = try decodeBody(TerminateAppRequest.self, from: request.body)
            let response = try withIssueCapture("terminate_app") {
                try mediaAndSystem.terminateApp(bundleId: req.appId)
            }
            return try HttpResponse.json(response)

        case ("POST", "/landing"):
            eventBuffer.clear()
            observer.resetTransientState()
            return try HttpResponse.json(
                SimpleResponse(ok: true, detail: "landed"),
                onSent: onLandingCallback
            )

        default:
            return HttpResponse.error(
                code: .badRequest,
                message: "Unknown route: \(request.method) \(request.path)",
                statusCode: 404
            )
        }
    }

    // MARK: - Request-Scoped XCTIssue Guard

    private func makeIssueError(
        operation: String,
        code: HelperErrorCode,
        issues: [String]
    ) -> HelperCommandError {
        let shortName = SnapshotPolicy.extractShortErrorName(
            descriptions: issues,
            fallback: "XCTIssue"
        )
        return HelperCommandError(
            code: code,
            message: "Operation '\(operation)' failed due to an XCTest issue (\(shortName))."
        )
    }

    private func withIssueCapture<T>(
        _ operation: String,
        issueErrorCode: HelperErrorCode = .internalError,
        body: () throws -> T
    ) throws -> T {
        let token = issueCollector.beginScope()
        do {
            let result = try body()
            let issues = issueCollector.endScope(token)
            if !issues.isEmpty {
                throw makeIssueError(operation: operation, code: issueErrorCode, issues: issues)
            }
            return result
        } catch {
            _ = issueCollector.endScope(token)
            throw error
        }
    }

    private func withIssueCapture<T>(
        _ operation: String,
        issueErrorCode: HelperErrorCode = .internalError,
        body: () async throws -> T
    ) async throws -> T {
        let token = issueCollector.beginScope()
        do {
            let result = try await body()
            let issues = issueCollector.endScope(token)
            if !issues.isEmpty {
                throw makeIssueError(operation: operation, code: issueErrorCode, issues: issues)
            }
            return result
        } catch {
            _ = issueCollector.endScope(token)
            throw error
        }
    }

    // MARK: - Action Orchestration

    private func clickElement(
        selector: ElementSelector,
        timeoutMs: Int?,
        durationMs: Int?,
        targetBundleId: String?
    ) async throws -> SimpleResponse {
        let (match, ctx, ambiguityWarning) = try await awaitMatch(
            selector: selector,
            timeoutMs: timeoutMs ?? 0,
            targetBundleId: targetBundleId
        )
        guard !match.boundsPx.isEmpty else {
            throw HelperCommandError(
                code: .elementNotFound,
                message: "The matched element has no visible area. Scroll it into view before interacting."
            )
        }

        let (tapPxX, tapPxY) = WindowPartitioner.clampedCenterPx(of: match.boundsPx)
        try OcclusionChecker.checkCrossWindowOcclusion(
            match: match,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            allWindows: ctx.windows,
            screenWidthPx: ctx.metrics.widthPx,
            screenHeightPx: ctx.metrics.heightPx,
            scale: ctx.metrics.scale
        )

        recordObservations(from: ctx)
        eventBuffer.markActionBoundary(nowUptime: currentUptime())

        let tapScreenPt = IosPointPt(
            x: SafeAreaGeometry.pxToPt(tapPxX, scale: ctx.metrics.scale),
            y: SafeAreaGeometry.pxToPt(tapPxY, scale: ctx.metrics.scale)
        )
        let holdSec = durationMs.map { Double($0) / 1000.0 } ?? PointerGesturePlanner.defaultTapHoldSec
        let plan = PointerGesturePlanner.planTap(
            atScreenPt: tapScreenPt,
            screenSizePt: ctx.metrics.sizePt,
            rotation: ctx.metrics.rotation,
            holdSec: holdSec
        )
        try synthesizePointerGesture(
            plan,
            name: durationMs != nil ? "TEA Long Press" : "TEA Tap"
        )

        if let durationMs {
            return SimpleResponse(
                ok: true,
                detail: "long-pressed \(match.description) at \(tapPxX),\(tapPxY) for \(durationMs)ms",
                warning: ambiguityWarning
            )
        }
        return SimpleResponse(
            ok: true,
            detail: "clicked \(match.description) at \(tapPxX),\(tapPxY)",
            warning: ambiguityWarning
        )
    }

    private func clickScreen(_ req: ClickScreenRequest) async throws -> SimpleResponse {
        try observer.ensureDeviceUnlocked()
        let metrics = try observer.readScreenMetrics()
        let (pxX, pxY, trimmedDesc) = try PointerGesturePlanner.resolveClickScreenPixels(
            req,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx
        )
        let plan = try PointerGesturePlanner.planClickScreen(
            pxX: pxX,
            pxY: pxY,
            durationMs: req.duration_ms,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            scale: metrics.scale,
            rotation: metrics.rotation
        )
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizePointerGesture(plan, name: "TEA Click Screen")
        return SimpleResponse(ok: true, detail: "clicked \(trimmedDesc) at \(Int(pxX)),\(Int(pxY))")
    }

    private func swipe(_ req: SwipeRequest) async throws -> SimpleResponse {
        try observer.ensureDeviceUnlocked()
        let metrics = try observer.readScreenMetrics()
        let plan = try PointerGesturePlanner.planSwipe(
            req,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            scale: metrics.scale,
            rotation: metrics.rotation
        )
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizePointerGesture(plan, name: "TEA Swipe")
        let x1 = PixelBounds.safeRoundedInt(req.x1) ?? 0
        let y1 = PixelBounds.safeRoundedInt(req.y1) ?? 0
        let x2 = PixelBounds.safeRoundedInt(req.x2) ?? 0
        let y2 = PixelBounds.safeRoundedInt(req.y2) ?? 0
        return SimpleResponse(
            ok: true,
            detail: "swipe \(x1),\(y1) -> \(x2),\(y2)"
        )
    }

    private func setText(_ req: SetTextRequest) throws -> SimpleResponse {
        guard !req.text.isEmpty else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "text must be non-empty on iOS; empty string does not clear existing text. Use backspace key or tap a clear button instead."
            )
        }
        try observer.ensureDeviceUnlocked()
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizeTextInput(
            req.text,
            errorCode: .setTextFailed,
            failureReason: "Failed to type text into the focused field"
        )
        return SimpleResponse(ok: true, detail: "typed (\(req.text.count) chars)")
    }

    private func pressKey(_ req: KeyPressRequest) async throws -> SimpleResponse {
        let normalized = req.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let repeats = min(200, max(1, req.count ?? 1))

        switch normalized {
        case "home":
            try observer.ensureDeviceUnlocked()
            eventBuffer.markActionBoundary(nowUptime: currentUptime())
            for _ in 0..<repeats {
                do {
                    try TEAWDABridge.pressHome()
                } catch {
                    let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                    throw HelperCommandError(
                        code: .keyFailed,
                        message: "Failed to press home button (\(shortName))."
                    )
                }
            }
            return SimpleResponse(ok: true, detail: "key home")

        case "enter":
            try observer.ensureDeviceUnlocked()
            eventBuffer.markActionBoundary(nowUptime: currentUptime())
            try synthesizeTextInput(
                String(repeating: "\n", count: repeats),
                errorCode: .keyFailed,
                failureReason: "Failed to send enter key"
            )
            return SimpleResponse(ok: true, detail: "key enter")

        case "backspace":
            try observer.ensureDeviceUnlocked()
            eventBuffer.markActionBoundary(nowUptime: currentUptime())
            let deletes = String(repeating: XCUIKeyboardKey.delete.rawValue, count: repeats)
            try synthesizeTextInput(
                deletes,
                errorCode: .keyFailed,
                failureReason: "Failed to send backspace key"
            )
            return SimpleResponse(ok: true, detail: "key backspace (count=\(repeats))")

        default:
            throw HelperCommandError(
                code: .unsupportedKey,
                message: "Key '\(req.key)' is not supported on iOS. Supported keys: home, enter, backspace."
            )
        }
    }

    // MARK: - State & Transient Waiting

    private func pollState() throws -> StateResponse {
        let nowEpochMs = currentEpochMs()
        let nowUptime = currentUptime()
        let obs = try observer.captureLightStateObservation()
        if !obs.locked {
            eventBuffer.recordObservations(
                activeBundleId: obs.activeBundleId,
                keyboardVisible: obs.sampledKeyboardVisible,
                banners: nil,
                nowUptime: nowUptime,
                nowEpochMs: nowEpochMs
            )
        }
        let drained = eventBuffer.drainUnseenEvents(nowUptime: nowUptime)
        return StateResponse(
            ok: true,
            now_epoch_ms: nowEpochMs,
            keyboard_visible: obs.keyboardVisible,
            active_app: obs.activeBundleId,
            events: drained,
            locked: obs.locked ? true : nil
        )
    }

    private func waitTransient(_ req: WaitTransientRequest) async throws -> TransientWaitResponse {
        let timeoutMs = req.timeout_ms ?? 3000
        guard timeoutMs >= 100, timeoutMs <= 5000 else {
            throw HelperCommandError(code: .badRequest, message: "timeout_ms must be between 100 and 5000.")
        }

        let mode = req.match_mode ?? .contains
        let startedAt = currentUptime()
        let deadline = startedAt + Double(timeoutMs) / 1000.0

        if let immediate = try eventBuffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: mode,
            pattern: req.text,
            nowUptime: startedAt
        ) {
            let elapsedMs = max(0, Int64(((currentUptime() - startedAt) * 1000.0).rounded()))
            return TransientWaitResponse(
                ok: true,
                matched: true,
                timed_out: false,
                kind: TransientWaitResponse.transientKindNotification,
                text: immediate.text,
                elapsed_ms: elapsedMs
            )
        }

        let pollStartSeq = eventBuffer.currentSeq
        while true {
            let obs = try observer.captureLightStateObservation(includeBanners: true)
            let nowUptime = currentUptime()
            if obs.locked {
                throw HelperCommandError(
                    code: .deviceLocked,
                    message: "Device is locked. Unlock the device before waiting for transient notifications."
                )
            }
            eventBuffer.recordObservations(
                activeBundleId: obs.activeBundleId,
                keyboardVisible: obs.sampledKeyboardVisible,
                banners: obs.bannerTexts,
                nowUptime: nowUptime,
                nowEpochMs: currentEpochMs()
            )

            if let hit = try eventBuffer.findMatchingEvent(
                kind: TransientWaitResponse.transientKindNotification,
                mode: mode,
                pattern: req.text,
                nowUptime: nowUptime,
                afterSeq: pollStartSeq,
                enforceLookback: false
            ) {
                let elapsedMs = max(0, Int64(((nowUptime - startedAt) * 1000.0).rounded()))
                return TransientWaitResponse(
                    ok: true,
                    matched: true,
                    timed_out: false,
                    kind: TransientWaitResponse.transientKindNotification,
                    text: hit.text,
                    elapsed_ms: elapsedMs
                )
            }

            if nowUptime >= deadline {
                let elapsedMs = max(0, Int64(((nowUptime - startedAt) * 1000.0).rounded()))
                return TransientWaitResponse(
                    ok: true,
                    matched: false,
                    timed_out: true,
                    kind: nil,
                    text: nil,
                    elapsed_ms: elapsedMs
                )
            }

            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    private func awaitMatch(
        selector: ElementSelector,
        timeoutMs: Int,
        targetBundleId: String?
    ) async throws -> (match: MatchedNode, ctx: SnapshotContext, warning: String?) {
        let clampedTimeoutMs = min(500, max(0, timeoutMs))
        let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)

        while true {
            let ctx = try await observer.captureSnapshotContext(
                includeSystem: selector.include_system_ui,
                targetBundleId: targetBundleId
            )
            let outcome = SelectorMatcher.match(
                selector: selector,
                windows: ctx.windows,
                scale: ctx.metrics.scale,
                screenWidthPx: ctx.metrics.widthPx,
                screenHeightPx: ctx.metrics.heightPx,
                visibleOnly: true
            )

            switch SelectorMatcher.selectForAction(outcome: outcome, selector: selector) {
            case .invalidSelector(let message):
                throw HelperCommandError(code: .invalidSelector, message: message)
            case .selected(let matched, let warning):
                return (matched, ctx, warning)
            case .retryableIndexOutOfRange(let message):
                if Date() >= deadline {
                    throw HelperCommandError(code: .elementIndexOutOfRange, message: message)
                }
            case .retryableNotFound(let message):
                if Date() >= deadline {
                    throw HelperCommandError(code: .elementNotFound, message: message)
                }
            }

            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    // MARK: - WDA Event Dispatch

    private func synthesizePointerGesture(_ plan: PointerGesturePlan, name: String) throws {
        let startPoint = CGPoint(x: plan.startPt.x, y: plan.startPt.y)
        let hasEndPoint = plan.endPt != nil && plan.moveOffsetSec != nil
        let endPoint = plan.endPt.map { CGPoint(x: $0.x, y: $0.y) } ?? .zero
        let moveOffsetSec = plan.moveOffsetSec ?? 0.0
        do {
            try TEAWDABridge.synthesizePointerGesture(
                withStart: startPoint,
                hasEndPoint: hasEndPoint,
                end: endPoint,
                moveOffsetSec: moveOffsetSec,
                liftOffsetSec: plan.liftOffsetSec,
                interfaceOrientation: plan.portraitInterfaceOrientation,
                name: name
            )
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to synthesize pointer gesture (\(shortName))."
            )
        }
    }

    private func synthesizeTextInput(
        _ text: String,
        errorCode: HelperErrorCode,
        failureReason: String
    ) throws {
        guard !text.isEmpty else { return }
        do {
            try TEAWDABridge.typeText(text, typingSpeed: Self.textInputTypingSpeed)
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: errorCode,
                message: "\(failureReason) (\(shortName))."
            )
        }
    }

    // MARK: - Small Utilities

    private func normalizedBundleId(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else {
            return nil
        }
        return trimmed
    }

    private func recordObservations(from ctx: SnapshotContext) {
        eventBuffer.recordObservations(
            activeBundleId: ctx.activeBundleId,
            keyboardVisible: ctx.keyboardVisible,
            banners: ctx.bannerTexts,
            nowUptime: currentUptime(),
            nowEpochMs: currentEpochMs()
        )
    }

    private func decodeBody<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let payload = data.isEmpty ? Data("{}".utf8) : data
        return try JSONDecoder().decode(type, from: payload)
    }

    private func currentEpochMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    }

    private func currentUptime() -> TimeInterval {
        ProcessInfo.processInfo.systemUptime
    }
}
