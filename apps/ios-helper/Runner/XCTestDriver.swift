import Foundation
import TeaIosCore
import UIKit
import XCTest

@MainActor
internal final class XCTestDriver {
    private static let springboardBundleId = "com.apple.springboard"
    private static let maxTreeDepth = 50
    private static let maxTreeNodes = 4000
    private static let snapshotBudgetSeconds: TimeInterval = 3.0
    private static let transientTtlSeconds: TimeInterval = 30.0
    private static let transientDedupeWindowSeconds: TimeInterval = 6.0
    private static let transientLookbackSeconds: TimeInterval = 2.0
    private static let maxBufferedEvents = 80

    struct ScreenMetrics {
        let widthPt: Double
        let heightPt: Double
        let scale: Double
        let rotation: Int
        let safeArea: SafeAreaInsetsPx

        var widthPx: Int {
            max(0, Int((widthPt * scale).rounded()))
        }

        var heightPx: Int {
            max(0, Int((heightPt * scale).rounded()))
        }
    }

    private struct BufferedEvent {
        let seq: Int64
        let monotonicTime: TimeInterval
        let dto: HelperEventDto
    }

    private struct ExtractedNode {
        let node: IosUiNode
        let screenFramePt: IosRectPt
    }

    private struct SnapshotContext {
        let metrics: ScreenMetrics
        let activeBundleId: String
        let windows: [IosWindowSnapshot]
        let keyboardVisible: Bool
        let bannerTexts: [String]
    }

    private let springboard = XCUIApplication(bundleIdentifier: springboardBundleId)
    private var cachedScale: Double?
    private var cachedStatusBarHeightPt: Double?

    private var eventBuffer: [BufferedEvent] = []
    private var nextEventSeq: Int64 = 1
    private var lastDrainedSeq: Int64 = 0
    private var actionBoundarySeq: Int64 = 0
    private var lastKeyboardVisible: Bool?
    private var activeBannerTexts: Set<String> = []

    private var onLandingCallback: (@Sendable () -> Void)?

    func setLandingHandler(_ callback: @escaping @Sendable () -> Void) {
        self.onLandingCallback = callback
    }

    // MARK: - HTTP Router

    func handle(_ request: HttpRequest, server: LoopbackHttpServer) async throws -> HttpResponse {
        switch (request.method, request.path) {
        case ("GET", "/ping"):
            let metrics = readScreenMetrics(statusBarHeightPt: cachedStatusBarHeightPt)
            let ping = PingResponse(
                ok: true,
                service: "tea-ios-helper",
                tokenSet: server.isTokenSet,
                width_pt: metrics.widthPt,
                height_pt: metrics.heightPt,
                scale: metrics.scale,
                rotation: metrics.rotation,
                safe_area: metrics.safeArea
            )
            return try HttpResponse.json(ping)

        case ("GET", "/tree"):
            let systemFlag = request.query("system").map {
                $0 == "1" || $0.caseInsensitiveCompare("true") == .orderedSame
            } ?? false
            let ctx = captureSnapshotContext(includeSystem: systemFlag)
            let selected = CompactTreeFormatter.selectWindows(ctx.windows, includeSystem: systemFlag)
            let text = CompactTreeFormatter.format(
                windows: selected,
                screenWidthPt: ctx.metrics.widthPt,
                screenHeightPt: ctx.metrics.heightPt,
                scale: ctx.metrics.scale,
                rotation: ctx.metrics.rotation,
                collapseOffscreen: true
            )
            return HttpResponse.plainText(text)

        case ("POST", "/find_elements"):
            let req = try decodeBody(FindElementsRequest.self, from: request.body)
            var effectiveSelector = req.selector
            effectiveSelector.include_system_ui = req.include_system_ui || req.selector.include_system_ui
            let limit = min(100, max(1, req.limit ?? 20))
            let ctx = captureSnapshotContext(includeSystem: effectiveSelector.include_system_ui)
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
                return HttpResponse.plainText("")
            case .invalidSelector(let message):
                throw HelperCommandError(code: .invalidSelector, message: message)
            }
            let text = CompactTreeFormatter.formatMatches(
                matches,
                screenWidthPx: ctx.metrics.widthPx,
                screenHeightPx: ctx.metrics.heightPx,
                rotation: ctx.metrics.rotation
            )
            return HttpResponse.plainText(text)

        case ("POST", "/click_element"):
            let req = try decodeBody(ClickElementRequest.self, from: request.body)
            let response = try await clickElement(selector: req.selector, timeoutMs: req.timeout_ms, durationMs: nil)
            return try HttpResponse.json(response)

        case ("POST", "/long_press_element"):
            let req = try decodeBody(LongPressElementRequest.self, from: request.body)
            let durationMs = min(10_000, max(200, req.duration_ms ?? 700))
            let response = try await clickElement(
                selector: req.selector,
                timeoutMs: req.timeout_ms,
                durationMs: durationMs
            )
            return try HttpResponse.json(response)

        case ("POST", "/click_screen"):
            let req = try decodeBody(ClickScreenRequest.self, from: request.body)
            let response = try clickScreen(req)
            return try HttpResponse.json(response)

        case ("POST", "/swipe"):
            let req = try decodeBody(SwipeRequest.self, from: request.body)
            let response = try swipe(req)
            return try HttpResponse.json(response)

        case ("POST", "/text"):
            let req = try decodeBody(SetTextRequest.self, from: request.body)
            let response = try await setText(req)
            return try HttpResponse.json(response)

        case ("POST", "/key"):
            let req = try decodeBody(KeyPressRequest.self, from: request.body)
            let response = try pressKey(req)
            return try HttpResponse.json(response)

        case ("GET", "/state"):
            let state = pollState()
            return try HttpResponse.json(state)

        case ("POST", "/wait_transient"):
            let req = try decodeBody(WaitTransientRequest.self, from: request.body)
            let result = try await waitTransient(req)
            return try HttpResponse.json(result)

        case ("POST", "/landing"):
            server.clearToken()
            clearTransientState()
            let callback = onLandingCallback
            return try HttpResponse.json(
                SimpleResponse(ok: true, detail: "landed"),
                onSent: callback
            )

        default:
            return HttpResponse.error(
                code: .badRequest,
                message: "Unknown route: \(request.method) \(request.path)",
                statusCode: 404
            )
        }
    }

    // MARK: - Actions

    private func clickElement(
        selector: ElementSelector,
        timeoutMs: Int?,
        durationMs: Int?
    ) async throws -> SimpleResponse {
        let (match, ctx) = try await awaitUniqueMatch(selector: selector, timeoutMs: timeoutMs ?? 3000)
        guard !match.boundsPx.isEmpty else {
            throw HelperCommandError(
                code: .elementNotFound,
                message: "The matched element has no visible area. Scroll it into view before interacting."
            )
        }

        let (tapPxX, tapPxY) = clampedCenterPx(of: match.boundsPx)
        try checkOcclusion(match: match, tapPxX: tapPxX, tapPxY: tapPxY, context: ctx)

        let tapPt = CGPoint(
            x: SafeAreaGeometry.pxToPt(tapPxX, scale: ctx.metrics.scale),
            y: SafeAreaGeometry.pxToPt(tapPxY, scale: ctx.metrics.scale)
        )
        recordTransientObservations(from: ctx, epochMs: currentEpochMs())
        markActionBoundary()
        let coord = screenCoordinate(atPt: tapPt)
        if let durationMs {
            coord.press(forDuration: Double(durationMs) / 1000.0)
            return SimpleResponse(
                ok: true,
                detail: "long-pressed \(match.description) at \(tapPxX),\(tapPxY) for \(durationMs)ms"
            )
        } else {
            coord.tap()
            return SimpleResponse(
                ok: true,
                detail: "clicked \(match.description) at \(tapPxX),\(tapPxY)"
            )
        }
    }

    private func clickScreen(_ req: ClickScreenRequest) throws -> SimpleResponse {
        guard req.x.isFinite, req.y.isFinite else {
            throw HelperCommandError(code: .badRequest, message: "Coordinates x and y must be finite numbers.")
        }
        let trimmedDesc = req.description.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedDesc.isEmpty {
            throw HelperCommandError(code: .badRequest, message: "Describe what is at the screen point.")
        }
        if (req.expected_width != nil) != (req.expected_height != nil) {
            throw HelperCommandError(
                code: .badRequest,
                message: "Provide both expected_width and expected_height together."
            )
        }

        let metrics = readScreenMetrics(statusBarHeightPt: cachedStatusBarHeightPt)
        guard metrics.widthPx > 0, metrics.heightPx > 0 else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable."
            )
        }

        if let expW = req.expected_width, let expH = req.expected_height {
            if expW != metrics.widthPx || expH != metrics.heightPx {
                throw HelperCommandError(
                    code: .screenGeometryChanged,
                    message: "Screen dimensions changed from \(expW)x\(expH) to \(metrics.widthPx)x\(metrics.heightPx); re-observe before clicking coordinates."
                )
            }
        }

        let unit = (req.unit ?? "px").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pxX: Double
        let pxY: Double
        switch unit {
        case "px":
            pxX = req.x
            pxY = req.y
        case "percent":
            guard req.x >= 0, req.x <= 100, req.y >= 0, req.y <= 100 else {
                throw HelperCommandError(
                    code: .badRequest,
                    message: "x and y must be in 0..100 with unit=percent."
                )
            }
            pxX = Double(max(0, metrics.widthPx - 1)) * req.x / 100.0
            pxY = Double(max(0, metrics.heightPx - 1)) * req.y / 100.0
        default:
            throw HelperCommandError(code: .badRequest, message: "unit must be \"px\" or \"percent\".")
        }

        guard pxX >= 0, pxY >= 0, pxX < Double(metrics.widthPx), pxY < Double(metrics.heightPx) else {
            throw HelperCommandError(
                code: .badRequest,
                message: "Screen point (\(Int(pxX)),\(Int(pxY))) is outside \(metrics.widthPx)x\(metrics.heightPx) pixels."
            )
        }

        let xPt = pxX / metrics.scale
        let yPt = pxY / metrics.scale
        markActionBoundary()
        let coord = screenCoordinate(atPt: CGPoint(x: xPt, y: yPt))
        if let rawDuration = req.duration_ms {
            let clamped = min(10_000, max(40, rawDuration))
            coord.press(forDuration: Double(clamped) / 1000.0)
        } else {
            coord.tap()
        }
        return SimpleResponse(
            ok: true,
            detail: "clicked \(trimmedDesc) at \(Int(pxX)),\(Int(pxY))"
        )
    }

    private func swipe(_ req: SwipeRequest) throws -> SimpleResponse {
        guard req.x1.isFinite, req.y1.isFinite, req.x2.isFinite, req.y2.isFinite else {
            throw HelperCommandError(code: .badRequest, message: "Swipe coordinates must be finite numbers.")
        }
        let metrics = readScreenMetrics(statusBarHeightPt: cachedStatusBarHeightPt)
        guard metrics.widthPx > 0, metrics.heightPx > 0 else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable."
            )
        }

        let clamped = SafeAreaGeometry.clampSwipe(
            x1: Int(req.x1.rounded()),
            y1: Int(req.y1.rounded()),
            x2: Int(req.x2.rounded()),
            y2: Int(req.y2.rounded()),
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            insets: metrics.safeArea
        )

        let startPt = CGPoint(
            x: SafeAreaGeometry.pxToPt(clamped.x1, scale: metrics.scale),
            y: SafeAreaGeometry.pxToPt(clamped.y1, scale: metrics.scale)
        )
        let endPt = CGPoint(
            x: SafeAreaGeometry.pxToPt(clamped.x2, scale: metrics.scale),
            y: SafeAreaGeometry.pxToPt(clamped.y2, scale: metrics.scale)
        )

        let durationMs = min(5000, max(50, req.duration ?? 400))
        let distancePt = hypot(endPt.x - startPt.x, endPt.y - startPt.y)

        markActionBoundary()
        let startCoord = screenCoordinate(atPt: startPt)
        let endCoord = screenCoordinate(atPt: endPt)
        if distancePt >= 1.0 {
            let velocity = max(50.0, distancePt / (Double(durationMs) / 1000.0))
            startCoord.press(
                forDuration: 0.01,
                thenDragTo: endCoord,
                withVelocity: XCUIGestureVelocity(velocity),
                thenHoldForDuration: 0.0
            )
        } else {
            startCoord.press(forDuration: Double(durationMs) / 1000.0)
        }

        return SimpleResponse(
            ok: true,
            detail: "swipe \(clamped.x1),\(clamped.y1) -> \(clamped.x2),\(clamped.y2)",
            warning: clamped.warning
        )
    }

    private func setText(_ req: SetTextRequest) async throws -> SimpleResponse {
        // DSH single-primitive rule: iOS POST /text is pure single-step append typing; reject append explicitly.
        if req.append != nil {
            throw HelperCommandError(
                code: .badRequest,
                message: "append is not supported on iOS; POST /text performs single-step append typing without an append option."
            )
        }

        var ctx: SnapshotContext
        var focusedElement: XCUIElement?
        var markedActionBoundary = false

        if let selector = req.target {
            let (match, matchedCtx) = try await awaitUniqueMatch(selector: selector, timeoutMs: req.timeout_ms ?? 1500)
            ctx = matchedCtx
            guard !match.boundsPx.isEmpty else {
                throw HelperCommandError(
                    code: .elementNotFound,
                    message: "The matched element has no visible area. Scroll it into view before interacting."
                )
            }
            let (tapPxX, tapPxY) = clampedCenterPx(of: match.boundsPx)
            try checkOcclusion(match: match, tapPxX: tapPxX, tapPxY: tapPxY, context: ctx)
            try validateTextTargetIsEditableAndEnabled(match)

            focusedElement = resolveFocusedTargetWithinMatch(match: match, context: ctx)
            if focusedElement == nil {
                let tapPt = CGPoint(
                    x: SafeAreaGeometry.pxToPt(tapPxX, scale: ctx.metrics.scale),
                    y: SafeAreaGeometry.pxToPt(tapPxY, scale: ctx.metrics.scale)
                )
                recordTransientObservations(from: ctx, epochMs: currentEpochMs())
                markActionBoundary()
                markedActionBoundary = true
                screenCoordinate(atPt: tapPt).tap()

                let waitDeadline = Date().addingTimeInterval(0.8)
                while Date() < waitDeadline {
                    try await Task.sleep(nanoseconds: 80_000_000)
                    ctx = captureSnapshotContext(includeSystem: selector.include_system_ui)
                    let effectiveMatch = SelectorMatcher.match(
                        selector: selector,
                        windows: ctx.windows,
                        scale: ctx.metrics.scale,
                        screenWidthPx: ctx.metrics.widthPx,
                        screenHeightPx: ctx.metrics.heightPx
                    ).selectedMatch ?? match
                    if let resolved = resolveFocusedTargetWithinMatch(match: effectiveMatch, context: ctx) {
                        focusedElement = resolved
                        break
                    }
                }
            }
            if focusedElement == nil {
                ctx = captureSnapshotContext(includeSystem: selector.include_system_ui)
                let effectiveMatch = SelectorMatcher.match(
                    selector: selector,
                    windows: ctx.windows,
                    scale: ctx.metrics.scale,
                    screenWidthPx: ctx.metrics.widthPx,
                    screenHeightPx: ctx.metrics.heightPx
                ).selectedMatch ?? match
                focusedElement = resolveFocusedTargetWithinMatch(match: effectiveMatch, context: ctx)
            }
            guard let verifiedTarget = focusedElement else {
                throw HelperCommandError(
                    code: .noFocus,
                    message: "Tapped target [\(match.description)] did not acquire input focus."
                )
            }
            focusedElement = verifiedTarget
        } else {
            let focusTimeoutMs = max(0, min(2500, req.timeout_ms ?? 1500))
            let deadline = Date().addingTimeInterval(Double(focusTimeoutMs) / 1000.0)
            var lastNotEditableType: String?
            while true {
                ctx = captureSnapshotContext(includeSystem: false)
                switch resolveFocusedInputTarget(in: ctx) {
                case .focused(let el):
                    focusedElement = el
                    lastNotEditableType = nil
                case .notEditable(let elementType):
                    focusedElement = nil
                    lastNotEditableType = elementType
                case .none:
                    focusedElement = nil
                    lastNotEditableType = nil
                }
                if focusedElement != nil || Date() >= deadline {
                    break
                }
                let remainingNs = UInt64(max(0.0, deadline.timeIntervalSinceNow) * 1_000_000_000)
                if remainingNs == 0 {
                    break
                }
                try await Task.sleep(nanoseconds: min(50_000_000, remainingNs))
            }
            if focusedElement == nil, let elementType = lastNotEditableType {
                throw HelperCommandError(
                    code: .notEditable,
                    message: "The focused element (\(elementType)) is not editable; tap an input field or use paste instead."
                )
            }
        }

        guard let targetElement = focusedElement else {
            throw HelperCommandError(
                code: .noFocus,
                message: "No focused text field. Tap the field first or pass a selector."
            )
        }

        if !markedActionBoundary {
            recordTransientObservations(from: ctx, epochMs: currentEpochMs())
            markActionBoundary()
        }
        if !req.text.isEmpty {
            targetElement.typeText(req.text)
        }
        return SimpleResponse(ok: true, detail: "typed (\(req.text.count) chars)")
    }

    private func pressKey(_ req: KeyPressRequest) throws -> SimpleResponse {
        let normalized = req.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let repeats = min(200, max(1, req.count ?? 1))

        switch normalized {
        case "home":
            markActionBoundary()
            for _ in 0..<repeats {
                XCUIDevice.shared.press(.home)
            }
            return SimpleResponse(ok: true, detail: "key home")

        case "enter":
            let ctx = captureSnapshotContext(includeSystem: false)
            guard let target = resolveKeyboardTargetElement(in: ctx) else {
                throw HelperCommandError(
                    code: .keyFailed,
                    message: "No focused element or active keyboard to receive enter key."
                )
            }
            recordTransientObservations(from: ctx, epochMs: currentEpochMs())
            markActionBoundary()
            target.typeText(String(repeating: "\n", count: repeats))
            return SimpleResponse(ok: true, detail: "key enter")

        case "backspace":
            let ctx = captureSnapshotContext(includeSystem: false)
            guard let target = resolveKeyboardTargetElement(in: ctx) else {
                throw HelperCommandError(
                    code: .keyFailed,
                    message: "No focused element or active keyboard to receive backspace key."
                )
            }
            recordTransientObservations(from: ctx, epochMs: currentEpochMs())
            markActionBoundary()
            let deletes = String(repeating: XCUIKeyboardKey.delete.rawValue, count: repeats)
            target.typeText(deletes)
            return SimpleResponse(ok: true, detail: "key backspace (count=\(repeats))")

        case "paste":
            let ctx = captureSnapshotContext(includeSystem: false)
            guard let target = resolveKeyboardTargetElement(in: ctx) else {
                throw HelperCommandError(
                    code: .noFocus,
                    message: "No focused text field or active keyboard to receive paste."
                )
            }
            recordTransientObservations(from: ctx, epochMs: currentEpochMs())
            markActionBoundary()
            target.typeKey("v", modifierFlags: .command)
            return SimpleResponse(ok: true, detail: "key paste")

        default:
            throw HelperCommandError(
                code: .unsupportedKey,
                message: "Key '\(req.key)' is not supported on iOS Simulator. Supported keys: home, enter, backspace."
            )
        }
    }

    private func pollState() -> StateResponse {
        let nowEpochMs = currentEpochMs()
        let ctx = captureSnapshotContext(includeSystem: false)
        recordTransientObservations(from: ctx, epochMs: nowEpochMs)
        let drained = drainUnseenEvents()
        return StateResponse(
            ok: true,
            now_epoch_ms: nowEpochMs,
            keyboard_visible: ctx.keyboardVisible,
            active_app: ctx.activeBundleId,
            events: drained
        )
    }

    private func waitTransient(_ req: WaitTransientRequest) async throws -> TransientWaitResponse {
        let query = req.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            throw HelperCommandError(
                code: .invalidSelector,
                message: "text must be a non-empty string."
            )
        }
        let timeoutMs = req.timeout_ms ?? 3000
        guard timeoutMs >= 100, timeoutMs <= 5000 else {
            throw HelperCommandError(
                code: .badRequest,
                message: "timeout_ms must be between 100 and 5000."
            )
        }

        let mode = req.match_mode ?? .contains
        let regex: NSRegularExpression?
        if mode == .regex {
            do {
                regex = try NSRegularExpression(
                    pattern: query,
                    options: [.caseInsensitive, .dotMatchesLineSeparators]
                )
            } catch {
                throw HelperCommandError(
                    code: .invalidSelector,
                    message: "text=\"\(query)\" is not a valid regular expression: \(error.localizedDescription)"
                )
            }
        } else {
            regex = nil
        }

        let startedAt = ProcessInfo.processInfo.systemUptime
        let deadline = startedAt + Double(timeoutMs) / 1000.0

        // Check events already observed after the latest action boundary within lookback window.
        evictExpiredEvents(nowUptime: startedAt)
        if let immediate = eventBuffer.last(where: { entry in
            entry.seq > actionBoundarySeq &&
                (startedAt - entry.monotonicTime) <= Self.transientLookbackSeconds &&
                entry.dto.kind == TransientWaitResponse.transientKindNotification &&
                matchesTransient(text: entry.dto.text, query: query, mode: mode, regex: regex)
        }) {
            let elapsedMs = max(0, Int64(((ProcessInfo.processInfo.systemUptime - startedAt) * 1000.0).rounded()))
            return TransientWaitResponse(
                ok: true,
                matched: true,
                timed_out: false,
                kind: TransientWaitResponse.transientKindNotification,
                text: immediate.dto.text,
                elapsed_ms: elapsedMs
            )
        }

        let pollStartSeq = nextEventSeq - 1
        while true {
            let ctx = captureSnapshotContext(includeSystem: false)
            let nowEpochMs = currentEpochMs()
            recordTransientObservations(from: ctx, epochMs: nowEpochMs)

            let nowUptime = ProcessInfo.processInfo.systemUptime
            if let hit = eventBuffer.last(where: { entry in
                entry.seq > pollStartSeq &&
                    entry.dto.kind == TransientWaitResponse.transientKindNotification &&
                    matchesTransient(text: entry.dto.text, query: query, mode: mode, regex: regex)
            }) {
                let elapsedMs = max(0, Int64(((nowUptime - startedAt) * 1000.0).rounded()))
                return TransientWaitResponse(
                    ok: true,
                    matched: true,
                    timed_out: false,
                    kind: TransientWaitResponse.transientKindNotification,
                    text: hit.dto.text,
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

    // MARK: - Selector Waiting & Occlusion

    private func awaitUniqueMatch(
        selector: ElementSelector,
        timeoutMs: Int
    ) async throws -> (MatchedNode, SnapshotContext) {
        let clampedTimeoutMs = min(30_000, max(0, timeoutMs))
        let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)

        while true {
            let ctx = captureSnapshotContext(includeSystem: selector.include_system_ui)
            let outcome = SelectorMatcher.match(
                selector: selector,
                windows: ctx.windows,
                scale: ctx.metrics.scale,
                screenWidthPx: ctx.metrics.widthPx,
                screenHeightPx: ctx.metrics.heightPx
            )

            switch outcome {
            case .invalidSelector(let message):
                throw HelperCommandError(code: .invalidSelector, message: message)
            case .ambiguous(_, let summary):
                throw HelperCommandError(code: .ambiguousElement, message: summary)
            case .matched(let matched):
                return (matched, ctx)
            case .indexOutOfRange(_, _, _, let message):
                if Date() >= deadline {
                    throw HelperCommandError(code: .elementIndexOutOfRange, message: message)
                }
            case .notFound(_, _, let message):
                if Date() >= deadline {
                    throw HelperCommandError(code: .elementNotFound, message: message)
                }
            }

            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    private func checkOcclusion(
        match: MatchedNode,
        tapPxX: Int,
        tapPxY: Int,
        context ctx: SnapshotContext
    ) throws {
        let screenBounds = PixelBounds(left: 0, top: 0, right: ctx.metrics.widthPx, bottom: ctx.metrics.heightPx)

        // 1. Cross-window occlusion check (soft keyboard + higher-Z SpringBoard overlays).
        for win in ctx.windows {
            if win.layer == match.windowLayer && win.type == match.windowType && win.appId == match.appId {
                continue
            }
            let winBoundsPx: PixelBounds
            if let rectPt = win.boundsPt, !rectPt.isEmpty {
                winBoundsPx = PixelBounds.fromPt(rectPt, scale: ctx.metrics.scale).intersected(with: screenBounds)
            } else {
                winBoundsPx = screenBounds
            }
            guard !winBoundsPx.isEmpty else { continue }
            guard tapPxX >= winBoundsPx.left, tapPxX < winBoundsPx.right,
                  tapPxY >= winBoundsPx.top, tapPxY < winBoundsPx.bottom else {
                continue
            }

            if win.type == .ime {
                if match.windowType != .ime && win.layer > match.windowLayer {
                    throw HelperCommandError(
                        code: .targetOccluded,
                        message: "Target [\(match.description)] is covered by the active soft keyboard (\(winBoundsPx.formatted)). Dismiss the keyboard or scroll the target into view before tapping."
                    )
                }
                continue
            }

            if win.type == .system && !win.focused {
                continue
            }

            if win.layer > match.windowLayer {
                let isFullScreen = ctx.metrics.widthPx > 0 && ctx.metrics.heightPx > 0 &&
                    Double(winBoundsPx.width) >= Double(ctx.metrics.widthPx) * 0.95 &&
                    Double(winBoundsPx.height) >= Double(ctx.metrics.heightPx) * 0.95
                if isFullScreen && !win.focused {
                    continue
                }
                let occluderName = win.appId ?? "system overlay"
                throw HelperCommandError(
                    code: .targetOccluded,
                    message: "Target [\(match.description)] is covered by upper window \(occluderName) (\(winBoundsPx.formatted)). Handle or dismiss the overlay before tapping."
                )
            }
        }

        // 2. Same-window XCTest hit-testing check (`!element.isHittable`) for enabled, non-chrome targets.
        let isContainerChrome = ["Application", "Window", "StatusBar", "Keyboard"].contains(match.normalizedType)
        if match.node.isEnabled && !isContainerChrome,
           let element = resolveXCUIElement(for: match, activeBundleId: ctx.activeBundleId, scale: ctx.metrics.scale),
           element.exists,
           !element.isHittable
        {
            throw HelperCommandError(
                code: .targetOccluded,
                message: "Target [\(match.description)] is not hittable (covered by an overlay or off-screen)."
            )
        }
    }

    // MARK: - Snapshot Capture & Window Merging

    private func captureSnapshotContext(includeSystem: Bool) -> SnapshotContext {
        let deadline = Date().addingTimeInterval(Self.snapshotBudgetSeconds)
        let sbSnapshot = try? springboard.snapshot()

        // Update cached status bar height for accurate notch / Dynamic Island safe areas.
        if let sbSnapshot, let statusHeight = findStatusBarHeightPt(in: sbSnapshot) {
            cachedStatusBarHeightPt = statusHeight
        }

        let metrics = readScreenMetrics(statusBarHeightPt: cachedStatusBarHeightPt)
        let screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
        let activeBundleId = resolveActiveBundleId(springboardSnapshot: sbSnapshot)

        var allWindows: [IosWindowSnapshot] = []
        var appKeyboards: [ExtractedNode] = []
        var sbKeyboards: [ExtractedNode] = []
        var alertWindows: [IosWindowSnapshot] = []
        var bannerWindows: [IosWindowSnapshot] = []
        var systemChromeWindows: [IosWindowSnapshot] = []
        var bannerTexts: [String] = []

        if activeBundleId != Self.springboardBundleId {
            // Extract SpringBoard alerts, sheets, dialogs, notification banners, keyboard, and system chrome.
            if let sbSnapshot {
                var sbCounter = 0
                if let sbNode = convertSnapshot(
                    sbSnapshot,
                    depth: 0,
                    nodeCount: &sbCounter,
                    deadline: deadline,
                    inheritedOffset: .zero
                ) {
                    let sbPartition = partitionSpringBoardNode(
                        sbNode,
                        screenWidthPt: metrics.widthPt,
                        screenHeightPt: metrics.heightPt
                    )
                    sbKeyboards.append(contentsOf: sbPartition.keyboards)
                    for overlay in sbPartition.blockingOverlays {
                        alertWindows.append(
                            IosWindowSnapshot(
                                appId: Self.springboardBundleId,
                                type: .system,
                                layer: 100,
                                boundsPt: overlay.screenFramePt.isEmpty ? screenRectPt : overlay.screenFramePt,
                                focused: true,
                                root: overlay.node
                            )
                        )
                    }
                    for banner in sbPartition.banners {
                        let text = extractReadableText(from: banner.node)
                        if !text.isEmpty {
                            bannerTexts.append(text)
                        }
                        bannerWindows.append(
                            IosWindowSnapshot(
                                appId: Self.springboardBundleId,
                                type: .system,
                                layer: 90,
                                boundsPt: banner.screenFramePt.isEmpty ? screenRectPt : banner.screenFramePt,
                                focused: true,
                                root: banner.node
                            )
                        )
                    }
                    if includeSystem, let chromeRoot = sbPartition.chromeRoot {
                        systemChromeWindows.append(
                            IosWindowSnapshot(
                                appId: Self.springboardBundleId,
                                type: .system,
                                layer: 80,
                                boundsPt: screenRectPt,
                                focused: false,
                                root: chromeRoot
                            )
                        )
                    }
                }
            }

            // Capture foreground app snapshot if deadline permits.
            if Date() < deadline {
                let activeApp = XCUIApplication(bundleIdentifier: activeBundleId)
                if let appSnap = try? activeApp.snapshot() {
                    var appCounter = 0
                    if let converted = convertSnapshot(
                        appSnap,
                        depth: 0,
                        nodeCount: &appCounter,
                        deadline: deadline,
                        inheritedOffset: .zero
                    ) {
                        let (cleanedAppRoot, extractedAppKeyboards) = extractKeyboards(from: converted)
                        appKeyboards.append(contentsOf: extractedAppKeyboards)
                        if let appRoot = cleanedAppRoot {
                            allWindows.append(
                                IosWindowSnapshot(
                                    appId: activeBundleId,
                                    type: .app,
                                    layer: 1,
                                    boundsPt: screenRectPt,
                                    focused: alertWindows.isEmpty,
                                    root: appRoot
                                )
                            )
                        }
                    }
                }
            }
        } else if let sbSnapshot {
            // SpringBoard itself is the foreground app (Home Screen / Switcher).
            var sbCounter = 0
            if let sbNode = convertSnapshot(
                sbSnapshot,
                depth: 0,
                nodeCount: &sbCounter,
                deadline: deadline,
                inheritedOffset: .zero
            ) {
                let sbPartition = partitionSpringBoardNode(
                    sbNode,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
                sbKeyboards.append(contentsOf: sbPartition.keyboards)
                for overlay in sbPartition.blockingOverlays {
                    alertWindows.append(
                        IosWindowSnapshot(
                            appId: Self.springboardBundleId,
                            type: .system,
                            layer: 100,
                            boundsPt: overlay.screenFramePt.isEmpty ? screenRectPt : overlay.screenFramePt,
                            focused: true,
                            root: overlay.node
                        )
                    )
                }
                for banner in sbPartition.banners {
                    let text = extractReadableText(from: banner.node)
                    if !text.isEmpty {
                        bannerTexts.append(text)
                    }
                    bannerWindows.append(
                        IosWindowSnapshot(
                            appId: Self.springboardBundleId,
                            type: .system,
                            layer: 90,
                            boundsPt: banner.screenFramePt.isEmpty ? screenRectPt : banner.screenFramePt,
                            focused: true,
                            root: banner.node
                        )
                    )
                }
                if let homeRoot = sbPartition.chromeRoot {
                    allWindows.append(
                        IosWindowSnapshot(
                            appId: Self.springboardBundleId,
                            type: .app,
                            layer: 1,
                            boundsPt: screenRectPt,
                            focused: alertWindows.isEmpty,
                            root: homeRoot
                        )
                    )
                }
            }
        }

        // Prefer active-app keyboards and deduplicate against SpringBoard keyboards (e.g. iOS 16+ InputUI).
        let visibleKeyboards = deduplicateKeyboards(appKeyboards + sbKeyboards)
        if !visibleKeyboards.isEmpty {
            let unionRect = unionRectPt(visibleKeyboards.map(\.screenFramePt)) ?? screenRectPt
            allWindows.append(
                IosWindowSnapshot(
                    appId: activeBundleId,
                    type: .ime,
                    layer: 50,
                    boundsPt: unionRect,
                    focused: false,
                    roots: visibleKeyboards.map(\.node)
                )
            )
        }

        allWindows.append(contentsOf: bannerWindows)
        allWindows.append(contentsOf: alertWindows)
        allWindows.append(contentsOf: systemChromeWindows)

        let hittableWindows = applyHittableFlags(windows: allWindows, metrics: metrics)
        return SnapshotContext(
            metrics: metrics,
            activeBundleId: activeBundleId,
            windows: hittableWindows,
            keyboardVisible: !visibleKeyboards.isEmpty,
            bannerTexts: bannerTexts
        )
    }

    private func convertSnapshot(
        _ snapshot: any XCUIElementSnapshot,
        depth: Int,
        nodeCount: inout Int,
        deadline: Date,
        inheritedOffset: IosPointPt,
        parentFrame: CGRect? = nil
    ) -> IosUiNode? {
        guard depth <= Self.maxTreeDepth, nodeCount < Self.maxTreeNodes, Date() < deadline else {
            return nil
        }
        nodeCount += 1

        let rawFrame = snapshot.frame
        let frameFinite = isFiniteRect(rawFrame)
        let framePt = frameFinite
            ? IosRectPt(
                x: Double(rawFrame.origin.x),
                y: Double(rawFrame.origin.y),
                width: Double(rawFrame.size.width),
                height: Double(rawFrame.size.height)
            )
            : .zero

        let elementType = snapshot.elementType
        let typeName = Self.elementTypeName(elementType)
        let identifier = nonEmpty(snapshot.identifier)

        // Fix cross-process window offset when an embedded remote Application reports local (0,0) coordinates
        // inside a parent container positioned elsewhere on screen.
        var localOffset: IosPointPt?
        var effectiveParentFrame = rawFrame
        if elementType == .application,
           let parentFrame,
           isFiniteRect(parentFrame),
           frameFinite,
           (abs(parentFrame.origin.x) > 0.5 || abs(parentFrame.origin.y) > 0.5),
           abs(rawFrame.origin.x) <= 0.5,
           abs(rawFrame.origin.y) <= 0.5,
           abs(rawFrame.size.width - parentFrame.size.width) <= 4.0
        {
            localOffset = IosPointPt(x: Double(parentFrame.origin.x), y: Double(parentFrame.origin.y))
        }
        let childInheritedOffset = localOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
        if !frameFinite {
            effectiveParentFrame = parentFrame ?? .zero
        }

        var children: [IosUiNode] = []
        if depth < Self.maxTreeDepth {
            let rawChildren = snapshot.children
            children.reserveCapacity(rawChildren.count)
            for child in rawChildren {
                if nodeCount >= Self.maxTreeNodes || Date() >= deadline {
                    break
                }
                if let convertedChild = convertSnapshot(
                    child,
                    depth: depth + 1,
                    nodeCount: &nodeCount,
                    deadline: deadline,
                    inheritedOffset: childInheritedOffset,
                    parentFrame: effectiveParentFrame
                ) {
                    children.append(convertedChild)
                }
            }
        }

        let hasArea = frameFinite && rawFrame.size.width > 0 && rawFrame.size.height > 0
        let isVisible = frameFinite && (hasArea || !children.isEmpty)

        return IosUiNode(
            elementType: typeName,
            appId: nil,
            label: nonEmpty(snapshot.label),
            title: nonEmpty(snapshot.title),
            value: stringifySnapshotValue(snapshot.value),
            placeholderValue: snapshot.placeholderValue.flatMap(nonEmpty),
            identifier: identifier,
            frame: framePt,
            isEnabled: snapshot.isEnabled,
            isSelected: snapshot.isSelected,
            hasFocus: snapshot.hasFocus,
            isHittable: false,
            isVisible: isVisible,
            crossProcessWindowOffset: localOffset,
            children: children
        )
    }

    private func applyHittableFlags(windows: [IosWindowSnapshot], metrics: ScreenMetrics) -> [IosWindowSnapshot] {
        let screenBounds = PixelBounds(left: 0, top: 0, right: metrics.widthPx, bottom: metrics.heightPx)
        let windowRects: [(type: IosWindowType, layer: Int, focused: Bool, bounds: PixelBounds)] = windows.map { win in
            let b: PixelBounds
            if let rect = win.boundsPt, !rect.isEmpty {
                b = PixelBounds.fromPt(rect, scale: metrics.scale).intersected(with: screenBounds)
            } else {
                b = screenBounds
            }
            return (win.type, win.layer, win.focused, b)
        }

        func isPointOccluded(pxX: Int, pxY: Int, ownType: IosWindowType, ownLayer: Int) -> Bool {
            for w in windowRects {
                if w.bounds.isEmpty { continue }
                guard pxX >= w.bounds.left, pxX < w.bounds.right,
                      pxY >= w.bounds.top, pxY < w.bounds.bottom else {
                    continue
                }
                if w.type == .ime {
                    if ownType != .ime && w.layer > ownLayer { return true }
                    continue
                }
                if w.type == .system && !w.focused {
                    continue
                }
                if w.layer > ownLayer {
                    let isFullScreen = metrics.widthPx > 0 && metrics.heightPx > 0 &&
                        Double(w.bounds.width) >= Double(metrics.widthPx) * 0.95 &&
                        Double(w.bounds.height) >= Double(metrics.heightPx) * 0.95
                    if isFullScreen && !w.focused { continue }
                    return true
                }
            }
            return false
        }

        func annotate(
            _ node: IosUiNode,
            offset: IosPointPt,
            winType: IosWindowType,
            winLayer: Int,
            winBounds: PixelBounds
        ) -> IosUiNode {
            let nextOffset = node.crossProcessWindowOffset.map { offset.adding($0) } ?? offset
            let rawPx = PixelBounds.fromPt(node.frame, offsetPt: nextOffset, scale: metrics.scale)
            let visiblePx = rawPx.intersected(with: winBounds)
            let isContainerChrome = ["Application", "Window", "StatusBar", "Keyboard"].contains(node.elementType)
            let hittable: Bool
            if node.isVisible && node.isEnabled && !isContainerChrome && !visiblePx.isEmpty {
                let (cx, cy) = clampedCenterPx(of: visiblePx)
                hittable = !isPointOccluded(pxX: cx, pxY: cy, ownType: winType, ownLayer: winLayer)
            } else {
                hittable = false
            }

            var updated = node
            updated.isHittable = hittable
            updated.children = node.children.map {
                annotate($0, offset: nextOffset, winType: winType, winLayer: winLayer, winBounds: winBounds)
            }
            return updated
        }

        return windows.enumerated().map { idx, win in
            let bounds = windowRects[idx].bounds
            var updated = win
            updated.roots = win.roots.map {
                annotate(
                    $0,
                    offset: win.crossProcessWindowOffset,
                    winType: win.type,
                    winLayer: win.layer,
                    winBounds: bounds
                )
            }
            return updated
        }
    }

    // MARK: - SpringBoard Partitioning & Foreground App Resolution

    private struct SpringBoardPartition {
        let keyboards: [ExtractedNode]
        let blockingOverlays: [ExtractedNode]
        let banners: [ExtractedNode]
        let chromeRoot: IosUiNode?
    }

    private func partitionSpringBoardNode(
        _ root: IosUiNode,
        screenWidthPt: Double,
        screenHeightPt: Double
    ) -> SpringBoardPartition {
        var keyboards: [ExtractedNode] = []
        var overlays: [ExtractedNode] = []
        var banners: [ExtractedNode] = []

        func walk(_ node: IosUiNode, inheritedOffset: IosPointPt) -> IosUiNode? {
            let effectiveOffset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
            let screenFrame = shiftedRectPt(node.frame, offset: effectiveOffset)

            if node.elementType == "Keyboard" {
                if !screenFrame.isEmpty {
                    keyboards.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                }
                return nil
            }
            if ["Alert", "Sheet", "Dialog"].contains(node.elementType) && !screenFrame.isEmpty {
                overlays.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                return nil
            }
            if isNotificationBannerNode(node, screenFrame: screenFrame, screenWidthPt: screenWidthPt, screenHeightPt: screenHeightPt) {
                banners.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                return nil
            }

            var copy = node
            copy.children = node.children.compactMap { walk($0, inheritedOffset: effectiveOffset) }
            if node.elementType == "Window" && copy.children.isEmpty && !node.children.isEmpty {
                return nil
            }
            return copy
        }

        let remaining = walk(root, inheritedOffset: .zero)
        return SpringBoardPartition(
            keyboards: keyboards,
            blockingOverlays: overlays,
            banners: banners,
            chromeRoot: remaining
        )
    }

    private func isNotificationBannerNode(
        _ node: IosUiNode,
        screenFrame: IosRectPt,
        screenWidthPt: Double,
        screenHeightPt: Double
    ) -> Bool {
        guard !screenFrame.isEmpty else { return false }
        guard !["Application", "Window", "StatusBar", "Keyboard", "Alert", "Sheet", "Dialog"].contains(node.elementType) else {
            return false
        }
        guard let id = node.identifier else { return false }
        let lowered = id.lowercased()
        let matchesBannerId =
            lowered.contains("notificationshortlook") ||
            lowered.contains("ncnotification") ||
            lowered.contains("notificationbanner") ||
            lowered.contains("shortlookview")
        guard matchesBannerId else { return false }
        // Notification banners render in the upper half of the display.
        if screenHeightPt > 0 && screenFrame.y > screenHeightPt * 0.45 {
            return false
        }
        if screenWidthPt > 0 && screenFrame.width < screenWidthPt * 0.4 {
            return false
        }
        return !extractReadableText(from: node).isEmpty
    }

    private func extractKeyboards(from root: IosUiNode) -> (cleanedRoot: IosUiNode?, keyboards: [ExtractedNode]) {
        var keyboards: [ExtractedNode] = []

        func strip(_ node: IosUiNode, inheritedOffset: IosPointPt) -> IosUiNode? {
            let effectiveOffset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
            let screenFrame = shiftedRectPt(node.frame, offset: effectiveOffset)
            if node.elementType == "Keyboard" {
                if !screenFrame.isEmpty {
                    keyboards.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                }
                return nil
            }
            var copy = node
            copy.children = node.children.compactMap { strip($0, inheritedOffset: effectiveOffset) }
            if node.elementType == "Window" && copy.children.isEmpty && !node.children.isEmpty {
                return nil
            }
            return copy
        }

        let cleaned = strip(root, inheritedOffset: .zero)
        return (cleaned, keyboards)
    }

    private func makeExtractedNode(
        _ node: IosUiNode,
        effectiveOffset: IosPointPt,
        screenFrame: IosRectPt
    ) -> ExtractedNode {
        var extracted = node
        let hasNonZeroOffset = abs(effectiveOffset.x) > 0.001 || abs(effectiveOffset.y) > 0.001
        extracted.crossProcessWindowOffset = hasNonZeroOffset ? effectiveOffset : nil
        return ExtractedNode(node: extracted, screenFramePt: screenFrame)
    }

    private func shiftedRectPt(_ rect: IosRectPt, offset: IosPointPt) -> IosRectPt {
        guard !rect.isEmpty, offset.isFinite else { return rect }
        return IosRectPt(
            x: rect.x + offset.x,
            y: rect.y + offset.y,
            width: rect.width,
            height: rect.height
        )
    }

    private func deduplicateKeyboards(_ candidates: [ExtractedNode]) -> [ExtractedNode] {
        var accepted: [ExtractedNode] = []
        for candidate in candidates {
            guard !candidate.screenFramePt.isEmpty else { continue }
            if let existingIdx = accepted.firstIndex(where: {
                framesOverlapSignificantly($0.screenFramePt, candidate.screenFramePt)
            }) {
                if countKeyboardLeafNodes(in: candidate.node) > countKeyboardLeafNodes(in: accepted[existingIdx].node) {
                    accepted[existingIdx] = candidate
                }
            } else {
                accepted.append(candidate)
            }
        }
        return accepted
    }

    private func framesOverlapSignificantly(_ a: IosRectPt, _ b: IosRectPt) -> Bool {
        guard !a.isEmpty, !b.isEmpty else { return false }
        let left = max(a.x, b.x)
        let top = max(a.y, b.y)
        let right = min(a.x + a.width, b.x + b.width)
        let bottom = min(a.y + a.height, b.y + b.height)
        guard right > left, bottom > top else { return false }
        let interArea = (right - left) * (bottom - top)
        let minArea = min(a.width * a.height, b.width * b.height)
        return minArea > 0 && (interArea / minArea) >= 0.5
    }

    private func countKeyboardLeafNodes(in node: IosUiNode) -> Int {
        var count = (node.elementType == "Key" || node.elementType == "Button") ? 1 : 0
        for child in node.children {
            count += countKeyboardLeafNodes(in: child)
        }
        return count
    }

    private func resolveActiveBundleId(springboardSnapshot: (any XCUIElementSnapshot)?) -> String {
        let ownRunnerId = Bundle.main.bundleIdentifier
        let ignored: Set<String> = Set([
            Self.springboardBundleId,
            "dev.tea.ioshelper.host",
            "dev.tea.ioshelper.uitests",
            ownRunnerId,
        ].compactMap { $0 })

        // 1. Inspect SpringBoard snapshot for scene containers (`sceneID:<bundleId>-...`) or embedded `.application`.
        if let sb = springboardSnapshot {
            var candidates: [String] = []
            collectCandidateBundleIds(from: sb, depth: 0, into: &candidates)
            for rawCandidate in candidates where !ignored.contains(rawCandidate) {
                let app = XCUIApplication(bundleIdentifier: rawCandidate)
                if app.state == .runningForeground {
                    return rawCandidate
                }
            }
        }

        // 2. Guarded runtime fallback via XCAXClient_iOS + XCUIApplicationProcessTracker (when SpringBoard omits scenes).
        for pidBundleId in probeForegroundBundleIdsViaRuntime() where !ignored.contains(pidBundleId) {
            let app = XCUIApplication(bundleIdentifier: pidBundleId)
            if app.state == .runningForeground {
                return pidBundleId
            }
        }

        return Self.springboardBundleId
    }

    private func collectCandidateBundleIds(
        from snapshot: any XCUIElementSnapshot,
        depth: Int,
        into out: inout [String]
    ) {
        guard depth <= 16 else { return }
        let id = snapshot.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if snapshot.elementType == .application && id.contains(".") && !out.contains(id) {
            out.append(id)
        }
        if id.hasPrefix("sceneID:") {
            let afterPrefix = String(id.dropFirst("sceneID:".count))
            // SpringBoard scene IDs typically look like `sceneID:com.example.my-app-default` or `-<UUID>`.
            if afterPrefix.hasSuffix("-default") {
                let candidate = String(afterPrefix.dropLast("-default".count))
                if candidate.contains(".") && !out.contains(candidate) {
                    out.append(candidate)
                }
            } else {
                // Probe hyphen splits from right to left so bundle IDs containing hyphens still resolve.
                var searchEnd = afterPrefix.endIndex
                while let hyphen = afterPrefix[..<searchEnd].lastIndex(of: "-") {
                    let candidate = String(afterPrefix[..<hyphen])
                    if candidate.contains(".") && !out.contains(candidate) {
                        out.append(candidate)
                    }
                    searchEnd = hyphen
                }
                if afterPrefix.contains(".") && !out.contains(afterPrefix) {
                    out.append(afterPrefix)
                }
            }
        }
        for child in snapshot.children {
            collectCandidateBundleIds(from: child, depth: depth + 1, into: &out)
        }
    }

    private func probeForegroundBundleIdsViaRuntime() -> [String] {
        guard let axClientClass = NSClassFromString("XCAXClient_iOS") as? NSObject.Type,
              let trackerClass = NSClassFromString("XCUIApplicationProcessTracker") as? NSObject.Type else {
            return []
        }
        let sharedClientSel = NSSelectorFromString("sharedClient")
        let activeAppsSel = NSSelectorFromString("activeApplications")
        let sharedTrackerSel = NSSelectorFromString("sharedTracker")
        let processWithPidSel = NSSelectorFromString("applicationProcessWithPID:")

        guard axClientClass.responds(to: sharedClientSel),
              trackerClass.responds(to: sharedTrackerSel),
              let clientObj = axClientClass.perform(sharedClientSel)?.takeUnretainedValue(),
              let trackerObj = trackerClass.perform(sharedTrackerSel)?.takeUnretainedValue() else {
            return []
        }

        guard (clientObj as AnyObject).responds(to: activeAppsSel),
              (trackerObj as AnyObject).responds(to: processWithPidSel),
              let activeApps = (clientObj as AnyObject).perform(activeAppsSel)?.takeUnretainedValue() as? [AnyObject] else {
            return []
        }

        var results: [String] = []
        let pidSel = NSSelectorFromString("processIdentifier")
        let bundleIdSel = NSSelectorFromString("bundleID")
        for item in activeApps {
            guard item.responds(to: pidSel),
                  let pidMethod = class_getInstanceMethod(type(of: item), pidSel) else {
                continue
            }
            typealias PidFn = @convention(c) (AnyObject, Selector) -> Int32
            let pidImp = unsafeBitCast(method_getImplementation(pidMethod), to: PidFn.self)
            let pid = pidImp(item, pidSel)
            guard pid > 0,
                  let procMethod = class_getInstanceMethod(type(of: trackerObj), processWithPidSel) else {
                continue
            }
            typealias ProcFn = @convention(c) (AnyObject, Selector, Int32) -> AnyObject?
            let procImp = unsafeBitCast(method_getImplementation(procMethod), to: ProcFn.self)
            guard let proc = procImp(trackerObj, processWithPidSel, pid),
                  proc.responds(to: bundleIdSel),
                  let bundleId = proc.perform(bundleIdSel)?.takeUnretainedValue() as? String,
                  !bundleId.isEmpty,
                  !results.contains(bundleId) else {
                continue
            }
            results.append(bundleId)
        }
        return results
    }

    // MARK: - Live Element Resolution & Coordinate Helpers

    private func resolveXCUIElement(
        for match: MatchedNode,
        activeBundleId: String,
        scale: Double
    ) -> XCUIElement? {
        let targetAppId = match.windowType == .system
            ? Self.springboardBundleId
            : (match.appId ?? activeBundleId)
        let screenFramePt = match.rawBoundsPx.isEmpty
            ? match.node.frame
            : rectPt(from: match.rawBoundsPx, scale: scale)
        return resolveLiveXCUIElement(
            node: match.node,
            windowType: match.windowType,
            appId: targetAppId,
            expectedScreenFramePt: screenFramePt,
            appPath: match.windowType == .app ? match.path : nil
        )
    }

    private func rectPt(from bounds: PixelBounds, scale: Double) -> IosRectPt {
        IosRectPt(
            x: SafeAreaGeometry.pxToPt(bounds.left, scale: scale),
            y: SafeAreaGeometry.pxToPt(bounds.top, scale: scale),
            width: SafeAreaGeometry.pxToPt(bounds.width, scale: scale),
            height: SafeAreaGeometry.pxToPt(bounds.height, scale: scale)
        )
    }

    private func resolveLiveXCUIElement(
        node: IosUiNode,
        windowType: IosWindowType,
        appId: String,
        expectedScreenFramePt: IosRectPt? = nil,
        appPath: [Int]? = nil
    ) -> XCUIElement? {
        let app = windowType == .system ? springboard : XCUIApplication(bundleIdentifier: appId)
        let targetType = Self.xcuiElementType(from: node.elementType)
        var query = app.descendants(matching: targetType)
        var narrowed = false

        if let id = nonEmpty(node.identifier) {
            query = query.matching(identifier: id)
            narrowed = true
        } else if let label = nonEmpty(node.label) {
            query = query.matching(NSPredicate(format: "label == %@", label))
            narrowed = true
        } else if let title = nonEmpty(node.title) {
            query = query.matching(NSPredicate(format: "title == %@", title))
            narrowed = true
        }

        let matchesFrame: (CGRect) -> Bool = { frame in
            if self.framesApproximatelyEqual(frame, node.frame) { return true }
            if let expectedScreenFramePt, self.framesApproximatelyEqual(frame, expectedScreenFramePt) {
                return true
            }
            return false
        }

        if narrowed {
            let count = min(query.count, 5)
            for idx in 0..<count {
                let candidate = query.element(boundBy: idx)
                if candidate.exists && matchesFrame(candidate.frame) {
                    return candidate
                }
            }
            return nil
        }

        // Fall back to structural child-index path only inside the app root.
        if windowType == .app, let appPath, appPath.count >= 2 {
            var current: XCUIElement = app
            for childIdx in appPath.dropFirst() {
                current = current.children(matching: .any).element(boundBy: childIdx)
            }
            if current.exists && matchesFrame(current.frame) {
                return current
            }
        }
        return nil
    }

    private enum FocusedInputResolution {
        case focused(XCUIElement)
        case notEditable(String)
        case none
    }

    private func resolveFocusedEditableElement(in ctx: SnapshotContext) -> XCUIElement? {
        if case .focused(let element) = resolveFocusedInputTarget(in: ctx) {
            return element
        }
        return nil
    }

    private func validateTextTargetIsEditableAndEnabled(_ match: MatchedNode) throws {
        guard match.node.isEnabled else {
            throw HelperCommandError(
                code: .notEditable,
                message: "Target [\(match.description)] is disabled and cannot accept text input."
            )
        }

        if isEditableType(match.normalizedType) {
            return
        }

        if let editableDescendant = findEditableDescendant(in: match.node) {
            guard editableDescendant.isEnabled else {
                throw HelperCommandError(
                    code: .notEditable,
                    message: "Target [\(match.description)] contains a disabled \(editableDescendant.elementType) and cannot accept text input."
                )
            }
            return
        }

        if match.normalizedType == "Other" || match.normalizedType == "WebView" {
            return
        }

        throw HelperCommandError(
            code: .notEditable,
            message: "Target [\(match.description)] (\(match.normalizedType)) is not editable; pass an editable field or tap it and call paste()."
        )
    }

    private func findEditableDescendant(in node: IosUiNode) -> IosUiNode? {
        for child in node.children where child.isVisible {
            if isEditableType(child.elementType) {
                return child
            }
            if let nested = findEditableDescendant(in: child) {
                return nested
            }
        }
        return nil
    }

    private func resolveFocusedTargetWithinMatch(
        match: MatchedNode,
        context ctx: SnapshotContext
    ) -> XCUIElement? {
        let matchBox = match.rawBoundsPx.isEmpty ? match.boundsPx : match.rawBoundsPx
        guard !matchBox.isEmpty else { return nil }

        let tolerancePx = max(2, Int((2.0 * ctx.metrics.scale).rounded()))
        let allowFocusedOther = !isEditableType(match.normalizedType) &&
            findEditableDescendant(in: match.node) == nil &&
            (match.normalizedType == "Other" || match.normalizedType == "WebView")

        let selectable = CompactTreeFormatter.selectWindows(ctx.windows, includeSystem: match.windowType == .system)
        var focusedEditableInMatch: (node: IosUiNode, boundsPx: PixelBounds, appId: String?, windowType: IosWindowType, path: [Int])?
        var focusedOtherInMatch: (node: IosUiNode, boundsPx: PixelBounds, appId: String?, windowType: IosWindowType, path: [Int])?
        var sawDeepestNonEditableWithinMatch = false

        func scan(
            _ node: IosUiNode,
            offset: IosPointPt,
            appId: String?,
            winType: IosWindowType,
            path: [Int]
        ) {
            guard node.isVisible else { return }
            let nextOffset = node.crossProcessWindowOffset.map { offset.adding($0) } ?? offset
            let effectiveAppId = node.appId ?? appId
            // Post-order: check deepest descendants first so outer containers never shadow an editable or non-editable leaf.
            for (childIdx, child) in node.children.enumerated() {
                scan(child, offset: nextOffset, appId: effectiveAppId, winType: winType, path: path + [childIdx])
            }

            guard node.hasFocus else { return }
            let nodeBounds = PixelBounds.fromPt(node.frame, offsetPt: nextOffset, scale: ctx.metrics.scale)
            guard !nodeBounds.isEmpty,
                  (isContained(nodeBounds, within: matchBox, tolerancePx: tolerancePx) ||
                   isContained(matchBox, within: nodeBounds, tolerancePx: tolerancePx))
            else {
                return
            }

            if isEditableType(node.elementType) {
                if node.isEnabled && focusedEditableInMatch == nil {
                    focusedEditableInMatch = (node, nodeBounds, effectiveAppId, winType, path)
                }
            } else if allowFocusedOther && node.elementType == "Other" && ctx.keyboardVisible && !sawDeepestNonEditableWithinMatch {
                if node.isEnabled && focusedOtherInMatch == nil {
                    focusedOtherInMatch = (node, nodeBounds, effectiveAppId, winType, path)
                }
            } else if focusedEditableInMatch == nil {
                sawDeepestNonEditableWithinMatch = true
            }
        }

        for win in selectable where win.type == match.windowType && win.type != .ime {
            let defaultWinAppId = win.type == .system ? Self.springboardBundleId : win.appId
            for (rootIdx, root) in win.roots.enumerated() {
                scan(root, offset: win.crossProcessWindowOffset, appId: defaultWinAppId, winType: win.type, path: [rootIdx])
            }
        }

        if let hit = focusedEditableInMatch ?? (allowFocusedOther ? focusedOtherInMatch : nil) {
            let targetAppId = hit.windowType == .system
                ? Self.springboardBundleId
                : (hit.appId ?? ctx.activeBundleId)
            let appPath = hit.windowType == .app ? hit.path : nil
            if let liveEl = resolveLiveXCUIElement(
                node: hit.node,
                windowType: hit.windowType,
                appId: targetAppId,
                expectedScreenFramePt: rectPt(from: hit.boundsPx, scale: ctx.metrics.scale),
                appPath: appPath
            ), liveEl.exists, liveEl.isEnabled {
                return liveEl
            }
            let app = hit.windowType == .system ? springboard : XCUIApplication(bundleIdentifier: targetAppId)
            let hitType = Self.xcuiElementType(from: hit.node.elementType)
            let focusedByType = app.descendants(matching: hitType)
                .matching(NSPredicate(format: "hasFocus == YES"))
            let count = min(focusedByType.count, 5)
            for idx in 0..<count {
                let candidate = focusedByType.element(boundBy: idx)
                guard candidate.exists && candidate.isEnabled else { continue }
                let candidatePx = PixelBounds.fromPt(
                    IosRectPt(
                        x: Double(candidate.frame.origin.x),
                        y: Double(candidate.frame.origin.y),
                        width: Double(candidate.frame.size.width),
                        height: Double(candidate.frame.size.height)
                    ),
                    scale: ctx.metrics.scale
                )
                if isContained(candidatePx, within: matchBox, tolerancePx: tolerancePx) ||
                    isContained(matchBox, within: candidatePx, tolerancePx: tolerancePx)
                {
                    return candidate
                }
            }
        }

        // Direct live-element fallback when the matched node itself gained focus without snapshot propagation.
        if (isEditableType(match.normalizedType) || (allowFocusedOther && ctx.keyboardVisible && !sawDeepestNonEditableWithinMatch)),
           match.node.isEnabled,
           let directEl = resolveXCUIElement(for: match, activeBundleId: ctx.activeBundleId, scale: ctx.metrics.scale),
           directEl.exists,
           directEl.isEnabled,
           directEl.hasFocus
        {
            return directEl
        }

        return nil
    }

    private func isContained(_ inner: PixelBounds, within container: PixelBounds, tolerancePx: Int) -> Bool {
        guard !inner.isEmpty, !container.isEmpty else { return false }
        return inner.left >= container.left - tolerancePx &&
            inner.right <= container.right + tolerancePx &&
            inner.top >= container.top - tolerancePx &&
            inner.bottom <= container.bottom + tolerancePx
    }

    private func resolveFocusedInputTarget(in ctx: SnapshotContext) -> FocusedInputResolution {
        var deepestEditable: (type: String, appId: String?)?
        var deepestFocusedLeaf: (type: String, appId: String?)?

        func findFocused(in node: IosUiNode, appId: String?) {
            guard node.isVisible else { return }
            let effectiveAppId = node.appId ?? appId
            // Post-order traversal visits deepest descendants first so outer containers never shadow deeper leaves.
            for child in node.children {
                findFocused(in: child, appId: effectiveAppId)
            }

            guard node.hasFocus else { return }
            if deepestFocusedLeaf == nil {
                deepestFocusedLeaf = (node.elementType, effectiveAppId)
            }
            if isEditableType(node.elementType), deepestEditable == nil {
                deepestEditable = (node.elementType, effectiveAppId)
            }
        }

        let selectable = CompactTreeFormatter.selectWindows(ctx.windows, includeSystem: false)
        for win in selectable where win.type != .ime {
            let defaultWinAppId = win.type == .system ? Self.springboardBundleId : win.appId
            for root in win.roots {
                findFocused(in: root, appId: defaultWinAppId)
            }
        }

        let chosen: (type: String, appId: String?)
        if let editable = deepestEditable {
            chosen = editable
        } else if let leaf = deepestFocusedLeaf {
            if leaf.type == "Other" && ctx.keyboardVisible {
                chosen = leaf
            } else {
                // Deepest focused node is non-editable (e.g., Button/Switch/Slider, or Other without keyboard).
                return .notEditable(leaf.type)
            }
        } else {
            return .none
        }

        let targetAppId = chosen.appId ?? ctx.activeBundleId
        let app = XCUIApplication(bundleIdentifier: targetAppId)
        let chosenType = Self.xcuiElementType(from: chosen.type)
        let focusedByType = app.descendants(matching: chosenType)
            .matching(NSPredicate(format: "hasFocus == YES"))
            .firstMatch
        if focusedByType.exists {
            return .focused(focusedByType)
        }
        let focused = app.descendants(matching: .any)
            .matching(NSPredicate(format: "hasFocus == YES"))
            .firstMatch
        if focused.exists {
            return .focused(focused)
        }
        if targetAppId != Self.springboardBundleId {
            let sbFocused = springboard.descendants(matching: chosenType)
                .matching(NSPredicate(format: "hasFocus == YES"))
                .firstMatch
            if sbFocused.exists {
                return .focused(sbFocused)
            }
            let sbAnyFocused = springboard.descendants(matching: .any)
                .matching(NSPredicate(format: "hasFocus == YES"))
                .firstMatch
            if sbAnyFocused.exists {
                return .focused(sbAnyFocused)
            }
        }
        return .none
    }

    private func resolveKeyboardTargetElement(in ctx: SnapshotContext) -> XCUIElement? {
        if let focused = resolveFocusedEditableElement(in: ctx) {
            return focused
        }
        let activeApp = XCUIApplication(bundleIdentifier: ctx.activeBundleId)
        let anyFocused = activeApp.descendants(matching: .any)
            .matching(NSPredicate(format: "hasFocus == YES"))
            .firstMatch
        if anyFocused.exists {
            return anyFocused
        }
        if ctx.keyboardVisible {
            return activeApp
        }
        return nil
    }

    private func screenCoordinate(atPt point: CGPoint) -> XCUICoordinate {
        let baseFrame = springboard.frame
        let origin = isFiniteRect(baseFrame) ? baseFrame.origin : .zero
        return springboard
            .coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: point.x - origin.x, dy: point.y - origin.y))
    }

    // MARK: - Metrics & Safe Area

    private func readScreenMetrics(statusBarHeightPt: Double?) -> ScreenMetrics {
        let windowScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first

        let scale: Double
        let rawSizePt: CGSize
        let sbFrame = springboard.frame
        let validSbSize: CGSize? = (isFiniteRect(sbFrame) && sbFrame.width > 1 && sbFrame.height > 1)
            ? sbFrame.size
            : nil

        if let windowScene {
            scale = max(1.0, Double(windowScene.screen.scale))
            rawSizePt = windowScene.screen.bounds.size
        } else {
            var fallbackImage: UIImage?
            if cachedScale == nil {
                let img = XCUIScreen.main.screenshot().image
                fallbackImage = img
                cachedScale = max(1.0, Double(img.scale))
            }
            scale = cachedScale ?? 2.0
            if let validSbSize {
                rawSizePt = validSbSize
            } else {
                let img = fallbackImage ?? XCUIScreen.main.screenshot().image
                rawSizePt = img.size
            }
        }

        var widthPt = max(0, Double(rawSizePt.width))
        var heightPt = max(0, Double(rawSizePt.height))

        let deviceOrientation = XCUIDevice.shared.orientation
        if deviceOrientation.isLandscape {
            if heightPt > widthPt {
                swap(&widthPt, &heightPt)
            }
        } else if deviceOrientation.isPortrait {
            if widthPt > heightPt {
                swap(&widthPt, &heightPt)
            }
        } else if let validSbSize {
            let sbIsLandscape = validSbSize.width > validSbSize.height
            let sbIsPortrait = validSbSize.height > validSbSize.width
            if sbIsLandscape && heightPt > widthPt {
                swap(&widthPt, &heightPt)
            } else if sbIsPortrait && widthPt > heightPt {
                swap(&widthPt, &heightPt)
            }
        }

        var detectedSafeAreaPx: SafeAreaInsetsPx?
        if let windowScene,
           let win = windowScene.windows.first(where: {
               $0.safeAreaInsets != .zero &&
                   ($0.bounds.width > $0.bounds.height) == (widthPt > heightPt)
           })
        {
            let insets = win.safeAreaInsets
            detectedSafeAreaPx = SafeAreaInsetsPx(
                top: max(0, Int((Double(insets.top) * scale).rounded())),
                bottom: max(0, Int((Double(insets.bottom) * scale).rounded())),
                left: max(0, Int((Double(insets.left) * scale).rounded())),
                right: max(0, Int((Double(insets.right) * scale).rounded()))
            )
        }

        let rotation = readRotation(widthPt: widthPt, heightPt: heightPt)

        let safeArea: SafeAreaInsetsPx
        if let detectedSafeAreaPx {
            safeArea = detectedSafeAreaPx
        } else {
            safeArea = estimateSafeAreaPx(
                widthPt: widthPt,
                heightPt: heightPt,
                scale: scale,
                statusBarHeightPt: statusBarHeightPt
            )
        }

        return ScreenMetrics(
            widthPt: widthPt,
            heightPt: heightPt,
            scale: scale,
            rotation: rotation,
            safeArea: safeArea
        )
    }

    private func readRotation(widthPt: Double, heightPt: Double) -> Int {
        switch XCUIDevice.shared.orientation {
        case .portrait:
            return 0
        case .landscapeLeft:
            return 90
        case .portraitUpsideDown:
            return 180
        case .landscapeRight:
            return 270
        default:
            return widthPt > heightPt ? 90 : 0
        }
    }

    private func estimateSafeAreaPx(
        widthPt: Double,
        heightPt: Double,
        scale: Double,
        statusBarHeightPt: Double?
    ) -> SafeAreaInsetsPx {
        let minDim = min(widthPt, heightPt)
        let maxDim = max(widthPt, heightPt)
        let isLandscape = widthPt > heightPt
        let isPad = UIDevice.current.userInterfaceIdiom == .pad || minDim >= 700.0
        let aspectRatio = minDim > 0 ? (maxDim / minDim) : 0

        let topPt: Double
        let bottomPt: Double
        let leftPt: Double
        let rightPt: Double

        if isPad {
            topPt = max(statusBarHeightPt ?? 24.0, 24.0)
            bottomPt = 20.0
            leftPt = 0
            rightPt = 0
        } else if aspectRatio >= 1.9 || (statusBarHeightPt ?? 0) >= 44.0 {
            if isLandscape {
                topPt = max(statusBarHeightPt ?? 0.0, 20.0)
                bottomPt = 21.0
                leftPt = 47.0
                rightPt = 47.0
            } else {
                topPt = max(statusBarHeightPt ?? 54.0, 47.0)
                bottomPt = 34.0
                leftPt = 0
                rightPt = 0
            }
        } else {
            topPt = max(statusBarHeightPt ?? 20.0, 20.0)
            bottomPt = 0
            leftPt = 0
            rightPt = 0
        }

        return SafeAreaInsetsPx(
            top: max(0, Int((topPt * scale).rounded())),
            bottom: max(0, Int((bottomPt * scale).rounded())),
            left: max(0, Int((leftPt * scale).rounded())),
            right: max(0, Int((rightPt * scale).rounded()))
        )
    }

    private func findStatusBarHeightPt(in snapshot: any XCUIElementSnapshot) -> Double? {
        if snapshot.elementType == .statusBar, isFiniteRect(snapshot.frame), snapshot.frame.height > 0 {
            return Double(snapshot.frame.height)
        }
        for child in snapshot.children {
            if let found = findStatusBarHeightPt(in: child) {
                return found
            }
        }
        return nil
    }

    // MARK: - Transient Event Buffer

    private func markActionBoundary() {
        actionBoundarySeq = nextEventSeq - 1
    }

    private func clearTransientState() {
        eventBuffer.removeAll()
        lastDrainedSeq = nextEventSeq - 1
        actionBoundarySeq = nextEventSeq - 1
        lastKeyboardVisible = nil
        activeBannerTexts.removeAll()
    }

    private func recordTransientObservations(from ctx: SnapshotContext, epochMs: Int64) {
        let nowUptime = ProcessInfo.processInfo.systemUptime
        evictExpiredEvents(nowUptime: nowUptime)

        if let prev = lastKeyboardVisible, prev != ctx.keyboardVisible {
            let kind = ctx.keyboardVisible ? "keyboard_shown" : "keyboard_hidden"
            appendEvent(
                kind: kind,
                pkg: ctx.activeBundleId,
                text: "",
                epochMs: epochMs,
                nowUptime: nowUptime,
                allowEmptyText: true
            )
        }
        lastKeyboardVisible = ctx.keyboardVisible

        var currentBanners: Set<String> = []
        var seenBanners: Set<String> = []
        for bannerText in ctx.bannerTexts {
            let normalized = Self.normalizeAndCapEventText(bannerText)
            guard !normalized.isEmpty else { continue }
            currentBanners.insert(normalized)
            guard seenBanners.insert(normalized).inserted else { continue }
            guard !activeBannerTexts.contains(normalized) else { continue }
            appendEvent(
                kind: TransientWaitResponse.transientKindNotification,
                pkg: nil,
                text: normalized,
                epochMs: epochMs,
                nowUptime: nowUptime,
                allowEmptyText: false
            )
        }
        activeBannerTexts = currentBanners
    }

    private static func normalizeAndCapEventText(_ text: String) -> String {
        let normalized = text
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        return normalized.count > 200 ? String(normalized.prefix(199)) + "…" : normalized
    }

    private func appendEvent(
        kind: String,
        pkg: String?,
        text: String,
        epochMs: Int64,
        nowUptime: TimeInterval,
        allowEmptyText: Bool
    ) {
        let capped = Self.normalizeAndCapEventText(text)
        if !allowEmptyText && capped.isEmpty {
            return
        }

        if !allowEmptyText && eventBuffer.contains(where: {
            $0.seq > actionBoundarySeq &&
                $0.dto.kind == kind &&
                $0.dto.pkg == pkg &&
                $0.dto.text == capped &&
                (nowUptime - $0.monotonicTime) <= Self.transientDedupeWindowSeconds
        }) {
            return
        }

        while eventBuffer.count >= Self.maxBufferedEvents {
            eventBuffer.removeFirst()
        }

        let dto = HelperEventDto(kind: kind, epoch_ms: epochMs, pkg: pkg, text: capped)
        eventBuffer.append(BufferedEvent(seq: nextEventSeq, monotonicTime: nowUptime, dto: dto))
        nextEventSeq += 1
    }

    private func drainUnseenEvents() -> [HelperEventDto] {
        let nowUptime = ProcessInfo.processInfo.systemUptime
        evictExpiredEvents(nowUptime: nowUptime)
        var out: [HelperEventDto] = []
        for entry in eventBuffer where entry.seq > lastDrainedSeq {
            out.append(entry.dto)
            lastDrainedSeq = entry.seq
        }
        return out
    }

    private func evictExpiredEvents(nowUptime: TimeInterval) {
        eventBuffer.removeAll { (nowUptime - $0.monotonicTime) > Self.transientTtlSeconds }
    }

    private func matchesTransient(
        text: String,
        query: String,
        mode: MatchMode,
        regex: NSRegularExpression?
    ) -> Bool {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch mode {
        case .exact:
            return normalized.caseInsensitiveCompare(query) == .orderedSame
        case .contains:
            return normalized.localizedCaseInsensitiveContains(query)
        case .regex:
            guard let regex else { return false }
            let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
            return regex.firstMatch(in: normalized, options: [], range: range) != nil
        }
    }

    // MARK: - Small Utilities

    private func decodeBody<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let payload = data.isEmpty ? Data("{}".utf8) : data
        return try JSONDecoder().decode(type, from: payload)
    }

    private func currentEpochMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    }

    private func clampedCenterPx(of bounds: PixelBounds) -> (Int, Int) {
        let rawX = (bounds.left + bounds.right) / 2
        let rawY = (bounds.top + bounds.bottom) / 2
        let x = bounds.right > bounds.left ? min(max(rawX, bounds.left), bounds.right - 1) : bounds.left
        let y = bounds.bottom > bounds.top ? min(max(rawY, bounds.top), bounds.bottom - 1) : bounds.top
        return (x, y)
    }

    private func extractReadableText(from node: IosUiNode) -> String {
        var parts: [String] = []
        func collect(_ current: IosUiNode) {
            for candidate in [current.title, current.label, current.value] {
                if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !text.isEmpty,
                   parts.last != text
                {
                    parts.append(text)
                }
            }
            for child in current.children {
                collect(child)
            }
        }
        collect(node)
        return parts.joined(separator: " ")
    }

    private func unionRectPt(_ rects: [IosRectPt]) -> IosRectPt? {
        let valid = rects.filter { !$0.isEmpty }
        guard let first = valid.first else { return nil }
        var minX = first.x
        var minY = first.y
        var maxX = first.x + first.width
        var maxY = first.y + first.height
        for rect in valid.dropFirst() {
            minX = min(minX, rect.x)
            minY = min(minY, rect.y)
            maxX = max(maxX, rect.x + rect.width)
            maxY = max(maxY, rect.y + rect.height)
        }
        return IosRectPt(x: minX, y: minY, width: max(0, maxX - minX), height: max(0, maxY - minY))
    }

    private func isFiniteRect(_ rect: CGRect) -> Bool {
        !rect.isNull && !rect.isInfinite &&
            rect.origin.x.isFinite && rect.origin.y.isFinite &&
            rect.size.width.isFinite && rect.size.height.isFinite
    }

    private func framesApproximatelyEqual(_ lhs: CGRect, _ rhs: IosRectPt) -> Bool {
        guard isFiniteRect(lhs), rhs.isFinite else { return false }
        return abs(Double(lhs.origin.x) - rhs.x) <= 2.0 &&
            abs(Double(lhs.origin.y) - rhs.y) <= 2.0 &&
            abs(Double(lhs.size.width) - rhs.width) <= 2.0 &&
            abs(Double(lhs.size.height) - rhs.height) <= 2.0
    }

    private func isEditableType(_ normalizedType: String) -> Bool {
        ["TextField", "SecureTextField", "SearchField", "TextView", "ComboBox"].contains(normalizedType)
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
    }

    private func stringifySnapshotValue(_ raw: Any?) -> String? {
        guard let raw else { return nil }
        if let str = raw as? String {
            return str
        }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue ? "1" : "0"
            }
            return num.stringValue
        }
        if let boolVal = raw as? Bool {
            return boolVal ? "1" : "0"
        }
        return String(describing: raw)
    }

    private static func elementTypeName(_ type: XCUIElement.ElementType) -> String {
        switch type {
        case .any: return "Any"
        case .other: return "Other"
        case .application: return "Application"
        case .group: return "Group"
        case .window: return "Window"
        case .sheet: return "Sheet"
        case .drawer: return "Drawer"
        case .alert: return "Alert"
        case .dialog: return "Dialog"
        case .button: return "Button"
        case .radioButton: return "RadioButton"
        case .radioGroup: return "RadioGroup"
        case .checkBox: return "CheckBox"
        case .disclosureTriangle: return "DisclosureTriangle"
        case .popUpButton: return "PopUpButton"
        case .comboBox: return "ComboBox"
        case .menuButton: return "MenuButton"
        case .toolbarButton: return "ToolbarButton"
        case .popover: return "Popover"
        case .keyboard: return "Keyboard"
        case .key: return "Key"
        case .navigationBar: return "NavigationBar"
        case .tabBar: return "TabBar"
        case .tabGroup: return "TabGroup"
        case .toolbar: return "Toolbar"
        case .statusBar: return "StatusBar"
        case .table: return "Table"
        case .tableRow: return "TableRow"
        case .tableColumn: return "TableColumn"
        case .outline: return "Outline"
        case .outlineRow: return "OutlineRow"
        case .browser: return "Browser"
        case .collectionView: return "CollectionView"
        case .slider: return "Slider"
        case .pageIndicator: return "PageIndicator"
        case .progressIndicator: return "ProgressIndicator"
        case .activityIndicator: return "ActivityIndicator"
        case .segmentedControl: return "SegmentedControl"
        case .picker: return "Picker"
        case .pickerWheel: return "PickerWheel"
        case .switch: return "Switch"
        case .toggle: return "Toggle"
        case .link: return "Link"
        case .image: return "Image"
        case .icon: return "Icon"
        case .searchField: return "SearchField"
        case .scrollView: return "ScrollView"
        case .scrollBar: return "ScrollBar"
        case .staticText: return "StaticText"
        case .textField: return "TextField"
        case .secureTextField: return "SecureTextField"
        case .datePicker: return "DatePicker"
        case .textView: return "TextView"
        case .menu: return "Menu"
        case .menuItem: return "MenuItem"
        case .menuBar: return "MenuBar"
        case .menuBarItem: return "MenuBarItem"
        case .map: return "Map"
        case .webView: return "WebView"
        case .incrementArrow: return "IncrementArrow"
        case .decrementArrow: return "DecrementArrow"
        case .timeline: return "Timeline"
        case .ratingIndicator: return "RatingIndicator"
        case .valueIndicator: return "ValueIndicator"
        case .splitGroup: return "SplitGroup"
        case .splitter: return "Splitter"
        case .relevanceIndicator: return "RelevanceIndicator"
        case .colorWell: return "ColorWell"
        case .helpTag: return "HelpTag"
        case .matte: return "Matte"
        case .dockItem: return "DockItem"
        case .ruler: return "Ruler"
        case .rulerMarker: return "RulerMarker"
        case .grid: return "Grid"
        case .levelIndicator: return "LevelIndicator"
        case .cell: return "Cell"
        case .layoutArea: return "LayoutArea"
        case .layoutItem: return "LayoutItem"
        case .handle: return "Handle"
        case .stepper: return "Stepper"
        case .tab: return "Tab"
        case .touchBar: return "TouchBar"
        case .statusItem: return "StatusItem"
        @unknown default: return "Other"
        }
    }

    private static let reverseElementTypeMap: [String: XCUIElement.ElementType] = [
        "Any": .any,
        "Other": .other,
        "Application": .application,
        "Group": .group,
        "Window": .window,
        "Sheet": .sheet,
        "Drawer": .drawer,
        "Alert": .alert,
        "Dialog": .dialog,
        "Button": .button,
        "RadioButton": .radioButton,
        "RadioGroup": .radioGroup,
        "CheckBox": .checkBox,
        "DisclosureTriangle": .disclosureTriangle,
        "PopUpButton": .popUpButton,
        "ComboBox": .comboBox,
        "MenuButton": .menuButton,
        "ToolbarButton": .toolbarButton,
        "Popover": .popover,
        "Keyboard": .keyboard,
        "Key": .key,
        "NavigationBar": .navigationBar,
        "TabBar": .tabBar,
        "TabGroup": .tabGroup,
        "Toolbar": .toolbar,
        "StatusBar": .statusBar,
        "Table": .table,
        "TableRow": .tableRow,
        "TableColumn": .tableColumn,
        "Outline": .outline,
        "OutlineRow": .outlineRow,
        "Browser": .browser,
        "CollectionView": .collectionView,
        "Slider": .slider,
        "PageIndicator": .pageIndicator,
        "ProgressIndicator": .progressIndicator,
        "ActivityIndicator": .activityIndicator,
        "SegmentedControl": .segmentedControl,
        "Picker": .picker,
        "PickerWheel": .pickerWheel,
        "Switch": .switch,
        "Toggle": .toggle,
        "Link": .link,
        "Image": .image,
        "Icon": .icon,
        "SearchField": .searchField,
        "ScrollView": .scrollView,
        "ScrollBar": .scrollBar,
        "StaticText": .staticText,
        "TextField": .textField,
        "SecureTextField": .secureTextField,
        "DatePicker": .datePicker,
        "TextView": .textView,
        "Menu": .menu,
        "MenuItem": .menuItem,
        "MenuBar": .menuBar,
        "MenuBarItem": .menuBarItem,
        "Map": .map,
        "WebView": .webView,
        "IncrementArrow": .incrementArrow,
        "DecrementArrow": .decrementArrow,
        "Timeline": .timeline,
        "RatingIndicator": .ratingIndicator,
        "ValueIndicator": .valueIndicator,
        "SplitGroup": .splitGroup,
        "Splitter": .splitter,
        "RelevanceIndicator": .relevanceIndicator,
        "ColorWell": .colorWell,
        "HelpTag": .helpTag,
        "Matte": .matte,
        "DockItem": .dockItem,
        "Ruler": .ruler,
        "RulerMarker": .rulerMarker,
        "Grid": .grid,
        "LevelIndicator": .levelIndicator,
        "Cell": .cell,
        "LayoutArea": .layoutArea,
        "LayoutItem": .layoutItem,
        "Handle": .handle,
        "Stepper": .stepper,
        "Tab": .tab,
        "TouchBar": .touchBar,
        "StatusItem": .statusItem,
    ]

    private static func xcuiElementType(from normalizedName: String) -> XCUIElement.ElementType {
        reverseElementTypeMap[normalizedName] ?? .any
    }
}
