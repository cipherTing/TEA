import Foundation
import ObjectiveC.runtime
import TeaIosCore
import UIKit
import XCTest

@MainActor
internal final class XCTestDriver {
    private static let springboardBundleId = "com.apple.springboard"
    private static let contactsLimitedAccessBundleId = "com.apple.ContactsUI.LimitedAccessPromptView"
    private static let maxTreeDepth = 50
    private static let maxTreeNodes = 4000
    private static let springboardSnapshotBudgetSeconds: TimeInterval = 1.2
    private static let activeAppSnapshotBudgetSeconds: TimeInterval = 3.0
    private static let transientTtlSeconds: TimeInterval = 30.0
    private static let transientDedupeWindowSeconds: TimeInterval = 6.0
    private static let transientLookbackSeconds: TimeInterval = 2.0
    private static let maxBufferedEvents = 80
    private static let textInputTypingSpeed: UInt64 = 30

    struct ScreenMetrics {
        let widthPt: Double
        let heightPt: Double
        let scale: Double
        let rotation: Int?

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
        let truncation: TreeTruncationInfo?
    }

    private struct LightStateObservation {
        let activeBundleId: String?
        let keyboardVisible: Bool
        let bannerTexts: [String]
    }

    private struct SnapshotConversionState {
        var nodeCount: Int = 0
        var truncation: TreeTruncationInfo? = nil

        mutating func recordTruncation(reason: String) {
            if truncation == nil {
                truncation = TreeTruncationInfo(reason: reason, nodeCount: nodeCount)
            }
        }
    }

    private let issueCollector: XCTIssueCollector
    private let serialGate = AsyncSerialGate()
    private let springboard = XCUIApplication(bundleIdentifier: springboardBundleId)

    private var eventBuffer: [BufferedEvent] = []
    private var nextEventSeq: Int64 = 1
    private var lastDrainedSeq: Int64 = 0
    private var actionBoundarySeq: Int64 = 0
    private var lastKeyboardVisible: Bool?
    private var activeBannerTexts: Set<String> = []

    private var onLandingCallback: (@Sendable () -> Void)?

    init(issueCollector: XCTIssueCollector = XCTIssueCollector()) {
        self.issueCollector = issueCollector
    }

    func setLandingHandler(_ callback: @escaping @Sendable () -> Void) {
        self.onLandingCallback = callback
    }

    // MARK: - HTTP Router

    func handle(_ request: HttpRequest, server: LoopbackHttpServer) async throws -> HttpResponse {
        if request.method == "GET" && request.path == "/ping" {
            let metrics = try readScreenMetrics(allowSpringboardFallback: !serialGate.isBusy)
            let ping = PingResponse(
                ok: true,
                service: "tea-ios-helper",
                tokenSet: server.isTokenSet,
                width_pt: metrics.widthPt,
                height_pt: metrics.heightPt,
                scale: metrics.scale,
                rotation: metrics.rotation
            )
            return try HttpResponse.json(ping)
        }

        return try await serialGate.withPermit {
            try await handleSerialized(request, server: server)
        }
    }

    private func handleSerialized(_ request: HttpRequest, server: LoopbackHttpServer) async throws -> HttpResponse {
        switch (request.method, request.path) {
        case ("GET", "/tree"):
            let systemFlag = request.query("system").map {
                $0 == "1" || $0.caseInsensitiveCompare("true") == .orderedSame
            } ?? false
            let text = try withIssueCapture("tree") {
                let ctx = try captureSnapshotContext(includeSystem: systemFlag)
                let selected = CompactTreeFormatter.selectWindows(ctx.windows, includeSystem: systemFlag)
                return CompactTreeFormatter.format(
                    windows: selected,
                    screenWidthPt: ctx.metrics.widthPt,
                    screenHeightPt: ctx.metrics.heightPt,
                    scale: ctx.metrics.scale,
                    rotation: ctx.metrics.rotation,
                    collapseOffscreen: true,
                    truncation: ctx.truncation
                )
            }
            return HttpResponse.plainText(text)

        case ("POST", "/find_elements"):
            let req = try decodeBody(FindElementsRequest.self, from: request.body)
            var effectiveSelector = req.selector
            effectiveSelector.include_system_ui = req.include_system_ui || req.selector.include_system_ui
            let limit = min(100, max(1, req.limit ?? 20))
            let text = try withIssueCapture("find_elements") {
                let ctx = try captureSnapshotContext(includeSystem: effectiveSelector.include_system_ui)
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
            let response = try await withIssueCapture("click_element") {
                try await clickElement(selector: req.selector, timeoutMs: req.timeout_ms, durationMs: nil)
            }
            return try HttpResponse.json(response)

        case ("POST", "/long_press_element"):
            let req = try decodeBody(LongPressElementRequest.self, from: request.body)
            let durationMs = min(10_000, max(200, req.duration_ms ?? 700))
            let response = try await withIssueCapture("long_press_element") {
                try await clickElement(
                    selector: req.selector,
                    timeoutMs: req.timeout_ms,
                    durationMs: durationMs
                )
            }
            return try HttpResponse.json(response)

        case ("POST", "/click_screen"):
            let req = try decodeBody(ClickScreenRequest.self, from: request.body)
            let response = try withIssueCapture("click_screen") {
                try clickScreen(req)
            }
            return try HttpResponse.json(response)

        case ("POST", "/swipe"):
            let req = try decodeBody(SwipeRequest.self, from: request.body)
            let response = try withIssueCapture("swipe") {
                try swipe(req)
            }
            return try HttpResponse.json(response)

        case ("POST", "/text"):
            let req = try decodeBody(SetTextRequest.self, from: request.body)
            let response = try await withIssueCapture("text") {
                try await setText(req)
            }
            return try HttpResponse.json(response)

        case ("POST", "/key"):
            let req = try decodeBody(KeyPressRequest.self, from: request.body)
            let response = try await withIssueCapture("key") {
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

    // MARK: - Request-Scoped XCTIssue Guard

    private func withIssueCapture<T>(_ operation: String, body: () throws -> T) throws -> T {
        let token = issueCollector.beginScope()
        do {
            let result = try body()
            let issues = issueCollector.endScope(token)
            if !issues.isEmpty {
                throw HelperCommandError(
                    code: .internalError,
                    message: "\(operation) failed: \(issues.joined(separator: "; "))"
                )
            }
            return result
        } catch {
            _ = issueCollector.endScope(token)
            throw error
        }
    }

    private func withIssueCapture<T>(_ operation: String, body: () async throws -> T) async throws -> T {
        let token = issueCollector.beginScope()
        do {
            let result = try await body()
            let issues = issueCollector.endScope(token)
            if !issues.isEmpty {
                throw HelperCommandError(
                    code: .internalError,
                    message: "\(operation) failed: \(issues.joined(separator: "; "))"
                )
            }
            return result
        } catch {
            _ = issueCollector.endScope(token)
            throw error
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
        try checkCrossWindowOcclusion(match: match, tapPxX: tapPxX, tapPxY: tapPxY, context: ctx)

        let tapPt = CGPoint(
            x: SafeAreaGeometry.pxToPt(tapPxX, scale: ctx.metrics.scale),
            y: SafeAreaGeometry.pxToPt(tapPxY, scale: ctx.metrics.scale)
        )
        recordTransientObservations(from: ctx, epochMs: currentEpochMs())
        markActionBoundary()
        let coord = screenCoordinate(atPt: tapPt, metrics: ctx.metrics)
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

        let metrics = try readScreenMetrics()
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
        let coord = screenCoordinate(atPt: CGPoint(x: xPt, y: yPt), metrics: metrics)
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
        let metrics = try readScreenMetrics()
        guard metrics.widthPx > 0, metrics.heightPx > 0 else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable."
            )
        }

        let x1 = Int(req.x1.rounded())
        let y1 = Int(req.y1.rounded())
        let x2 = Int(req.x2.rounded())
        let y2 = Int(req.y2.rounded())

        let startPt = CGPoint(
            x: SafeAreaGeometry.pxToPt(x1, scale: metrics.scale),
            y: SafeAreaGeometry.pxToPt(y1, scale: metrics.scale)
        )
        let endPt = CGPoint(
            x: SafeAreaGeometry.pxToPt(x2, scale: metrics.scale),
            y: SafeAreaGeometry.pxToPt(y2, scale: metrics.scale)
        )

        let durationMs = min(5000, max(50, req.duration ?? 400))
        let distancePt = hypot(endPt.x - startPt.x, endPt.y - startPt.y)

        markActionBoundary()
        let startCoord = screenCoordinate(atPt: startPt, metrics: metrics)
        let endCoord = screenCoordinate(atPt: endPt, metrics: metrics)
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
            detail: "swipe \(x1),\(y1) -> \(x2),\(y2)"
        )
    }

    private func setText(_ req: SetTextRequest) async throws -> SimpleResponse {
        if req.append != nil {
            throw HelperCommandError(
                code: .badRequest,
                message: "append is not supported on iOS; POST /text performs single-step append typing without an append option."
            )
        }

        if let selector = req.target {
            let (match, ctx) = try await awaitUniqueMatch(selector: selector, timeoutMs: req.timeout_ms ?? 1500)
            guard !match.boundsPx.isEmpty else {
                throw HelperCommandError(
                    code: .elementNotFound,
                    message: "The matched element has no visible area. Scroll it into view before interacting."
                )
            }
            let (tapPxX, tapPxY) = clampedCenterPx(of: match.boundsPx)
            try checkCrossWindowOcclusion(match: match, tapPxX: tapPxX, tapPxY: tapPxY, context: ctx)
            guard match.node.isEnabled else {
                throw HelperCommandError(
                    code: .notEditable,
                    message: "Target [\(match.description)] is disabled and cannot accept text input."
                )
            }

            recordTransientObservations(from: ctx, epochMs: currentEpochMs())
            markActionBoundary()

            if !hasFocusInSubtree(match.node) {
                let tapPt = CGPoint(
                    x: SafeAreaGeometry.pxToPt(tapPxX, scale: ctx.metrics.scale),
                    y: SafeAreaGeometry.pxToPt(tapPxY, scale: ctx.metrics.scale)
                )
                screenCoordinate(atPt: tapPt, metrics: ctx.metrics).tap()
                try await Task.sleep(nanoseconds: 80_000_000)

                // Re-match after tapping; never reuse stale pre-tap bounds if the page navigated or target vanished.
                let refreshedCtx = try captureSnapshotContext(includeSystem: selector.include_system_ui)
                let outcome = SelectorMatcher.match(
                    selector: selector,
                    windows: refreshedCtx.windows,
                    scale: refreshedCtx.metrics.scale,
                    screenWidthPx: refreshedCtx.metrics.widthPx,
                    screenHeightPx: refreshedCtx.metrics.heightPx,
                    visibleOnly: true
                )
                switch outcome {
                case .matched(let refreshed):
                    guard !refreshed.boundsPx.isEmpty else {
                        throw HelperCommandError(
                            code: .elementNotFound,
                            message: "Target [\(refreshed.description)] became off-screen after tapping."
                        )
                    }
                    guard refreshed.node.isEnabled else {
                        throw HelperCommandError(
                            code: .notEditable,
                            message: "Target [\(refreshed.description)] became disabled after tapping."
                        )
                    }
                case .ambiguous(_, let summary):
                    throw HelperCommandError(
                        code: .ambiguousElement,
                        message: "Target became ambiguous after tapping: \(summary)"
                    )
                case .indexOutOfRange(_, _, _, let message):
                    throw HelperCommandError(
                        code: .elementIndexOutOfRange,
                        message: "Target no longer matched after tapping: \(message)"
                    )
                case .notFound(_, _, let message):
                    throw HelperCommandError(
                        code: .elementNotFound,
                        message: "Target disappeared or screen changed after tapping: \(message)"
                    )
                case .invalidSelector(let message):
                    throw HelperCommandError(code: .invalidSelector, message: message)
                }
            }
        } else {
            markActionBoundary()
        }

        if !req.text.isEmpty {
            try await synthesizeTextInput(req.text)
        }
        return SimpleResponse(ok: true, detail: "typed (\(req.text.count) chars)")
    }

    private func pressKey(_ req: KeyPressRequest) async throws -> SimpleResponse {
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
            markActionBoundary()
            try await synthesizeTextInput(String(repeating: "\n", count: repeats))
            return SimpleResponse(ok: true, detail: "key enter")

        case "backspace":
            markActionBoundary()
            let deletes = String(repeating: XCUIKeyboardKey.delete.rawValue, count: repeats)
            try await synthesizeTextInput(deletes)
            return SimpleResponse(ok: true, detail: "key backspace (count=\(repeats))")

        default:
            throw HelperCommandError(
                code: .unsupportedKey,
                message: "Key '\(req.key)' is not supported on iOS Simulator. Supported keys: home, enter, backspace."
            )
        }
    }

    /// Dispatches keyboard input directly via XCTest's event synthesizer in a single shot
    /// (mirrors WDA `FBTypeText` / Maestro `PointerEventPath.pathForTextInput` without any 500ms split).
    /// Invokes `-[XCTRunnerDaemonSession synthesizeEvent:completion:]` directly on the concrete
    /// session/synthesizer object (never `class_getInstanceMethod` on an `_NSXPCDistantObject` proxy)
    /// so XCTest routes via `remoteInterfaceCapabilities` cleanly on Xcode 15–26+.
    private func synthesizeTextInput(_ text: String) async throws {
        guard !text.isEmpty else { return }

        guard let pathClass = NSClassFromString("XCPointerEventPath") as? NSObject.Type,
              let recordClass = NSClassFromString("XCSynthesizedEventRecord") as? NSObject.Type
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest keyboard event synthesis classes are unavailable on this runtime."
            )
        }

        let allocSel = NSSelectorFromString("alloc")
        let initTextSel = NSSelectorFromString("initForTextInput")
        let typeTextSel = NSSelectorFromString("typeText:atOffset:typingSpeed:shouldRedact:")
        let initRecordSel = NSSelectorFromString("initWithName:")
        let addPathSel = NSSelectorFromString("addPointerEventPath:")
        let eventSynthesizerSel = NSSelectorFromString("eventSynthesizer")
        let sharedSessionSel = NSSelectorFromString("sharedSession")
        let synthesizeSel = NSSelectorFromString("synthesizeEvent:completion:")

        guard let pathAllocMethod = class_getClassMethod(pathClass, allocSel),
              let pathInitMethod = class_getInstanceMethod(pathClass, initTextSel),
              let pathTypeMethod = class_getInstanceMethod(pathClass, typeTextSel),
              let recordAllocMethod = class_getClassMethod(recordClass, allocSel),
              let recordInitMethod = class_getInstanceMethod(recordClass, initRecordSel),
              let recordAddMethod = class_getInstanceMethod(recordClass, addPathSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest keyboard event synthesis selectors are unavailable on this runtime."
            )
        }

        typealias AllocFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>?
        typealias Init0Fn = @convention(c) (UnsafeMutableRawPointer, Selector) -> Unmanaged<NSObject>?
        typealias InitNameFn = @convention(c) (UnsafeMutableRawPointer, Selector, NSString) -> Unmanaged<NSObject>?
        typealias TypeTextFn = @convention(c) (NSObject, Selector, NSString, TimeInterval, UInt64, Bool) -> Void
        typealias AddPathFn = @convention(c) (NSObject, Selector, NSObject) -> Void
        typealias SharedSessionFn = @convention(c) (AnyClass, Selector) -> Unmanaged<NSObject>?
        typealias SynthesizeEventFn = @convention(c) (
            NSObject,
            Selector,
            NSObject,
            @escaping @convention(block) (ObjCBool, NSError?) -> Void
        ) -> Unmanaged<AnyObject>?

        let pathAllocImp = unsafeBitCast(method_getImplementation(pathAllocMethod), to: AllocFn.self)
        let pathInitImp = unsafeBitCast(method_getImplementation(pathInitMethod), to: Init0Fn.self)
        let pathTypeImp = unsafeBitCast(method_getImplementation(pathTypeMethod), to: TypeTextFn.self)
        guard let rawPath = pathAllocImp(pathClass, allocSel),
              let initPath = pathInitImp(rawPath.toOpaque(), initTextSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to initialize XCPointerEventPath for text input."
            )
        }
        let pathObj = initPath.takeRetainedValue()
        pathTypeImp(pathObj, typeTextSel, text as NSString, 0.0, Self.textInputTypingSpeed, false)

        let recordAllocImp = unsafeBitCast(method_getImplementation(recordAllocMethod), to: AllocFn.self)
        let recordInitImp = unsafeBitCast(method_getImplementation(recordInitMethod), to: InitNameFn.self)
        let recordAddImp = unsafeBitCast(method_getImplementation(recordAddMethod), to: AddPathFn.self)
        guard let rawRecord = recordAllocImp(recordClass, allocSel),
              let initRecord = recordInitImp(rawRecord.toOpaque(), initRecordSel, "TEA Text Input" as NSString)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to initialize XCSynthesizedEventRecord for text input."
            )
        }
        let recordObj = initRecord.takeRetainedValue()
        recordAddImp(recordObj, addPathSel, pathObj)

        // Obtain the concrete XCTRunnerDaemonSession (via XCUIDevice.shared.eventSynthesizer
        // or XCTRunnerDaemonSession.sharedSession), which directly implements synthesizeEvent:completion:.
        var synthesizerObj: NSObject?
        let sharedDevice = XCUIDevice.shared as NSObject
        if sharedDevice.responds(to: eventSynthesizerSel),
           let synth = sharedDevice.perform(eventSynthesizerSel)?.takeUnretainedValue() as? NSObject
        {
            synthesizerObj = synth
        }
        if synthesizerObj == nil,
           let sessionClass = NSClassFromString("XCTRunnerDaemonSession") as? NSObject.Type,
           let sharedSessionMethod = class_getClassMethod(sessionClass, sharedSessionSel)
        {
            let sharedSessionImp = unsafeBitCast(
                method_getImplementation(sharedSessionMethod),
                to: SharedSessionFn.self
            )
            synthesizerObj = sharedSessionImp(sessionClass, sharedSessionSel)?.takeUnretainedValue()
        }

        guard let targetSynthesizer = synthesizerObj,
              let synthesizeMethod = class_getInstanceMethod(type(of: targetSynthesizer), synthesizeSel)
        else {
            throw HelperCommandError(
                code: .internalError,
                message: "XCTest event synthesizer does not implement synthesizeEvent:completion:."
            )
        }
        let synthesizeImp = unsafeBitCast(
            method_getImplementation(synthesizeMethod),
            to: SynthesizeEventFn.self
        )

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let resumeLock = NSLock()
            var resumed = false
            _ = synthesizeImp(targetSynthesizer, synthesizeSel, recordObj) { success, error in
                resumeLock.lock()
                let shouldResume = !resumed
                resumed = true
                resumeLock.unlock()
                guard shouldResume else { return }
                if let error {
                    continuation.resume(
                        throwing: HelperCommandError(
                            code: .internalError,
                            message: "Keyboard event synthesis failed: \(error.localizedDescription)"
                        )
                    )
                } else if !success.boolValue {
                    continuation.resume(
                        throwing: HelperCommandError(
                            code: .internalError,
                            message: "Keyboard event synthesis did not succeed."
                        )
                    )
                } else {
                    continuation.resume()
                }
            }
        }
    }

    private func pollState() throws -> StateResponse {
        let nowEpochMs = currentEpochMs()
        let obs = try captureLightStateObservation()
        recordTransientObservations(
            activeBundleId: obs.activeBundleId,
            keyboardVisible: obs.keyboardVisible,
            bannerTexts: obs.bannerTexts,
            epochMs: nowEpochMs
        )
        let drained = drainUnseenEvents()
        return StateResponse(
            ok: true,
            now_epoch_ms: nowEpochMs,
            keyboard_visible: obs.keyboardVisible,
            active_app: obs.activeBundleId,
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
            let obs = try captureLightStateObservation()
            let nowEpochMs = currentEpochMs()
            recordTransientObservations(
                activeBundleId: obs.activeBundleId,
                keyboardVisible: obs.keyboardVisible,
                bannerTexts: obs.bannerTexts,
                epochMs: nowEpochMs
            )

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

    // MARK: - Selector Waiting & Cross-Window Occlusion

    private func awaitUniqueMatch(
        selector: ElementSelector,
        timeoutMs: Int
    ) async throws -> (MatchedNode, SnapshotContext) {
        let clampedTimeoutMs = min(30_000, max(0, timeoutMs))
        let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)

        while true {
            let ctx = try captureSnapshotContext(includeSystem: selector.include_system_ui)
            let outcome = SelectorMatcher.match(
                selector: selector,
                windows: ctx.windows,
                scale: ctx.metrics.scale,
                screenWidthPx: ctx.metrics.widthPx,
                screenHeightPx: ctx.metrics.heightPx,
                visibleOnly: true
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

    private func checkCrossWindowOcclusion(
        match: MatchedNode,
        tapPxX: Int,
        tapPxY: Int,
        context ctx: SnapshotContext
    ) throws {
        let screenBounds = PixelBounds(left: 0, top: 0, right: ctx.metrics.widthPx, bottom: ctx.metrics.heightPx)

        // Check cross-window occlusion in descending Z-layer order; skip windows without concrete bounds.
        let sortedWindows = CompactTreeFormatter.sortWindowsDescending(ctx.windows)
        for win in sortedWindows {
            if win.layer == match.windowLayer && win.type == match.windowType && win.appId == match.appId {
                continue
            }
            guard let rectPt = win.boundsPt, !rectPt.isEmpty else {
                continue
            }
            let winBoundsPx = PixelBounds.fromPt(rectPt, scale: ctx.metrics.scale).intersected(with: screenBounds)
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
    }

    // MARK: - Lightweight State Observation (No Full Active-App Snapshot)

    private func captureLightStateObservation() throws -> LightStateObservation {
        let activeBundleId = resolveForegroundBundleId(springboardSnapshot: nil)
        let metrics = try readScreenMetrics()
        let keyboardVisible = hasVisibleKeyboard(activeBundleId: activeBundleId)
        let bannerTexts = collectSpringBoardBannerTexts(
            screenWidthPt: metrics.widthPt,
            screenHeightPt: metrics.heightPt
        )
        return LightStateObservation(
            activeBundleId: activeBundleId,
            keyboardVisible: keyboardVisible,
            bannerTexts: bannerTexts
        )
    }

    private func hasVisibleKeyboard(activeBundleId: String?) -> Bool {
        if let activeBundleId, activeBundleId != Self.springboardBundleId {
            let activeKb = XCUIApplication(bundleIdentifier: activeBundleId).keyboards.firstMatch
            if activeKb.exists, isFiniteRect(activeKb.frame),
               activeKb.frame.size.width > 0, activeKb.frame.size.height > 0
            {
                return true
            }
        }
        let sbKb = springboard.keyboards.firstMatch
        return sbKb.exists && isFiniteRect(sbKb.frame) &&
            sbKb.frame.size.width > 0 && sbKb.frame.size.height > 0
    }

    private func collectSpringBoardBannerTexts(screenWidthPt: Double, screenHeightPt: Double) -> [String] {
        let predicate = NSPredicate(
            format: "identifier CONTAINS[c] 'notificationshortlook' OR identifier CONTAINS[c] 'ncnotification' OR identifier CONTAINS[c] 'notificationbanner' OR identifier CONTAINS[c] 'shortlookview'"
        )
        let query = springboard.descendants(matching: .any).matching(predicate)
        let matchCount = min(query.count, 5)
        guard matchCount > 0 else { return [] }

        let deadline = Date().addingTimeInterval(0.4)
        var texts: [String] = []
        for idx in 0..<matchCount {
            if Date() >= deadline { break }
            let element = query.element(boundBy: idx)
            guard element.exists else { continue }
            let frame = element.frame
            guard isFiniteRect(frame), frame.size.width > 0, frame.size.height > 0 else { continue }
            if screenHeightPt > 0 && Double(frame.origin.y) > screenHeightPt * 0.45 { continue }
            if screenWidthPt > 0 && Double(frame.size.width) < screenWidthPt * 0.4 { continue }

            var text = ""
            if let snap = try? element.snapshot() {
                var state = SnapshotConversionState()
                if let node = convertSnapshot(
                    snap,
                    depth: 0,
                    state: &state,
                    deadline: deadline,
                    inheritedOffset: .zero,
                    parentWindowContextID: nil
                ) {
                    text = extractReadableText(from: node)
                }
            }
            if text.isEmpty {
                text = [element.title, element.label]
                    .compactMap { nonEmpty($0) }
                    .joined(separator: " ")
            }
            if !text.isEmpty && !texts.contains(text) {
                texts.append(text)
            }
        }
        return texts
    }

    // MARK: - Snapshot Capture & Window Merging

    private func captureSnapshotContext(includeSystem: Bool) throws -> SnapshotContext {
        let sbDeadline = Date().addingTimeInterval(Self.springboardSnapshotBudgetSeconds)
        let sbSnapshot = try? springboard.snapshot()

        let metrics = try readScreenMetrics()
        let screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
        guard let activeBundleId = resolveForegroundBundleId(springboardSnapshot: sbSnapshot) else {
            throw HelperCommandError(
                code: .internalError,
                message: "Could not determine the foreground application; unable to capture foreground UI tree."
            )
        }

        var allWindows: [IosWindowSnapshot] = []
        var appKeyboards: [ExtractedNode] = []
        var sbKeyboards: [ExtractedNode] = []
        var alertWindows: [IosWindowSnapshot] = []
        var bannerWindows: [IosWindowSnapshot] = []
        var systemChromeWindows: [IosWindowSnapshot] = []
        var bannerTexts: [String] = []
        var sbState = SnapshotConversionState()
        var appState = SnapshotConversionState()

        if activeBundleId != Self.springboardBundleId {
            // Extract SpringBoard alerts, sheets, dialogs, notification banners, keyboard, and system chrome
            // under its own 1.2s budget so SpringBoard never starves the active app capture.
            if let sbSnapshot {
                if let sbNode = convertSnapshot(
                    sbSnapshot,
                    depth: 0,
                    state: &sbState,
                    deadline: sbDeadline,
                    inheritedOffset: .zero,
                    parentWindowContextID: nil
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
                                boundsPt: overlay.screenFramePt.isEmpty ? nil : overlay.screenFramePt,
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
                                boundsPt: banner.screenFramePt.isEmpty ? nil : banner.screenFramePt,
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

            // Single-channel honest snapshot capture for foreground app (zero silent fallback).
            let appDeadline = Date().addingTimeInterval(Self.activeAppSnapshotBudgetSeconds)
            let activeApp = XCUIApplication(bundleIdentifier: activeBundleId)
            let appSnap: any XCUIElementSnapshot
            do {
                appSnap = try activeApp.snapshot()
            } catch {
                throw HelperCommandError(
                    code: .internalError,
                    message: "Failed to capture UI hierarchy for \(activeBundleId): \(error.localizedDescription)"
                )
            }
            if let converted = convertSnapshot(
                appSnap,
                depth: 0,
                state: &appState,
                deadline: appDeadline,
                inheritedOffset: .zero,
                parentWindowContextID: nil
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
        } else {
            // OS reported SpringBoard itself as foreground (Home Screen / App Switcher).
            guard let sbSnapshot else {
                throw HelperCommandError(
                    code: .internalError,
                    message: "Failed to capture UI hierarchy for \(Self.springboardBundleId)."
                )
            }
            let homeDeadline = Date().addingTimeInterval(Self.activeAppSnapshotBudgetSeconds)
            if let sbNode = convertSnapshot(
                sbSnapshot,
                depth: 0,
                state: &appState,
                deadline: homeDeadline,
                inheritedOffset: .zero,
                parentWindowContextID: nil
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
                            boundsPt: overlay.screenFramePt.isEmpty ? nil : overlay.screenFramePt,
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
                            boundsPt: banner.screenFramePt.isEmpty ? nil : banner.screenFramePt,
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
            let unionRect = unionRectPt(visibleKeyboards.map(\.screenFramePt))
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

        let truncation = appState.truncation ?? sbState.truncation
        return SnapshotContext(
            metrics: metrics,
            activeBundleId: activeBundleId,
            windows: allWindows,
            keyboardVisible: !visibleKeyboards.isEmpty,
            bannerTexts: bannerTexts,
            truncation: truncation
        )
    }

    private func convertSnapshot(
        _ snapshot: any XCUIElementSnapshot,
        depth: Int,
        state: inout SnapshotConversionState,
        deadline: Date,
        inheritedOffset: IosPointPt,
        parentWindowContextID: Double?
    ) -> IosUiNode? {
        if depth > Self.maxTreeDepth {
            state.recordTruncation(reason: "depth")
            return nil
        }
        if state.nodeCount >= Self.maxTreeNodes {
            state.recordTruncation(reason: "nodes")
            return nil
        }
        if Date() >= deadline {
            state.recordTruncation(reason: "timeout")
            return nil
        }
        state.nodeCount += 1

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

        // Maestro three-signal cross-process window offset:
        // `windowContextID` transition + remote subtree (`isRemote`) + finite `visibleFrame`.
        let windowContextID = kvcDouble(snapshot, "windowContextID") ?? 0
        let localOffset = frameFinite
            ? crossProcessWindowOffset(
                snapshot: snapshot,
                rawFramePt: framePt,
                parentWindowContextID: parentWindowContextID,
                windowContextID: windowContextID
            )
            : nil
        let childInheritedOffset = localOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset

        var children: [IosUiNode] = []
        let rawChildren = snapshot.children
        if depth < Self.maxTreeDepth {
            children.reserveCapacity(rawChildren.count)
            for child in rawChildren {
                if state.nodeCount >= Self.maxTreeNodes {
                    state.recordTruncation(reason: "nodes")
                    break
                }
                if Date() >= deadline {
                    state.recordTruncation(reason: "timeout")
                    break
                }
                if let convertedChild = convertSnapshot(
                    child,
                    depth: depth + 1,
                    state: &state,
                    deadline: deadline,
                    inheritedOffset: childInheritedOffset,
                    parentWindowContextID: windowContextID
                ) {
                    children.append(convertedChild)
                }
            }
        } else if !rawChildren.isEmpty {
            state.recordTruncation(reason: "depth")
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

    private func crossProcessWindowOffset(
        snapshot: any XCUIElementSnapshot,
        rawFramePt: IosRectPt,
        parentWindowContextID: Double?,
        windowContextID: Double
    ) -> IosPointPt? {
        guard let parentWindowContextID,
              parentWindowContextID != 0,
              windowContextID != 0,
              parentWindowContextID != windowContextID,
              containsRemoteSubtree(snapshot),
              let visibleRect = snapshotVisibleFrame(snapshot)
        else {
            return nil
        }

        let dx = Double(visibleRect.origin.x) - rawFramePt.x
        let dy = Double(visibleRect.origin.y) - rawFramePt.y
        guard dx.isFinite, dy.isFinite, (abs(dx) > 0.001 || abs(dy) > 0.001) else {
            return nil
        }
        return IosPointPt(x: dx, y: dy)
    }

    private func containsRemoteSubtree(_ snapshot: any XCUIElementSnapshot) -> Bool {
        if isRemoteSnapshot(snapshot) { return true }
        return snapshot.children.contains(where: isRemoteSnapshot)
    }

    private func isRemoteSnapshot(_ snapshot: any XCUIElementSnapshot) -> Bool {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString("isRemote"))
        else {
            return false
        }
        return (obj.value(forKey: "isRemote") as? NSNumber)?.boolValue ?? false
    }

    private func snapshotVisibleFrame(_ snapshot: any XCUIElementSnapshot) -> CGRect? {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString("visibleFrame")),
              let value = obj.value(forKey: "visibleFrame") as? NSValue
        else {
            return nil
        }
        let rect = value.cgRectValue
        return isFiniteRect(rect) ? rect : nil
    }

    private func kvcDouble(_ snapshot: any XCUIElementSnapshot, _ key: String) -> Double? {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString(key))
        else {
            return nil
        }
        return (obj.value(forKey: key) as? NSNumber)?.doubleValue
    }

    // MARK: - Foreground App Resolution (Honest OS Probes Only)

    private func resolveForegroundBundleId(
        springboardSnapshot: (any XCUIElementSnapshot)?
    ) -> String? {
        let ownRunnerId = Bundle.main.bundleIdentifier
        let ignoredHelperIds: Set<String> = Set([
            "dev.tea.ioshelper.host",
            "dev.tea.ioshelper.uitests",
            "com.apple.InputUI",
            ownRunnerId,
        ].compactMap { $0 })

        var observedSpringboardForeground = false

        // 1. Primary: runtime `XCAXClient_iOS.activeApplications()` filtered to `.runningForeground`.
        for bundleId in probeActiveBundleIdsViaRuntime() where !ignoredHelperIds.contains(bundleId) {
            if bundleId == Self.springboardBundleId {
                if springboard.state == .runningForeground {
                    observedSpringboardForeground = true
                }
                continue
            }
            let app = XCUIApplication(bundleIdentifier: bundleId)
            if app.state == .runningForeground {
                return bundleId
            }
        }

        // 2. iOS 18+ Contacts Limited Access prompt runs in a dedicated out-of-process UI bundle.
        if #available(iOS 18.0, *) {
            let contactsPrompt = XCUIApplication(bundleIdentifier: Self.contactsLimitedAccessBundleId)
            if contactsPrompt.state == .runningForeground {
                return Self.contactsLimitedAccessBundleId
            }
        }

        // 3. Optional SpringBoard snapshot `sceneID:<bundleId>-...` or embedded `.application`.
        if let sb = springboardSnapshot {
            var candidates: [String] = []
            collectCandidateBundleIds(from: sb, depth: 0, into: &candidates)
            for rawCandidate in candidates where !ignoredHelperIds.contains(rawCandidate) && rawCandidate != Self.springboardBundleId {
                let app = XCUIApplication(bundleIdentifier: rawCandidate)
                if app.state == .runningForeground {
                    return rawCandidate
                }
            }
        }

        // 4. Return SpringBoard ONLY when the OS probe genuinely reported it as foreground; never fabricate.
        return observedSpringboardForeground ? Self.springboardBundleId : nil
    }

    private func probeActiveBundleIdsViaRuntime() -> [String] {
        let sharedDevice = XCUIDevice.shared as NSObject
        let axInterfaceSel = NSSelectorFromString("accessibilityInterface")
        let activeForegroundAppsSel = NSSelectorFromString("activeForegroundApplications")
        let activeAppsSel = NSSelectorFromString("activeApplications")
        let appMonitorSel = NSSelectorFromString("applicationMonitor")
        let processWithPidSel = NSSelectorFromString("applicationProcessWithPID:")
        let pidSel = NSSelectorFromString("processIdentifier")
        let bundleIdSel = NSSelectorFromString("bundleID")

        guard sharedDevice.responds(to: axInterfaceSel),
              let axClient = sharedDevice.perform(axInterfaceSel)?.takeUnretainedValue() as? NSObject
        else {
            return []
        }

        var results: [String] = []

        // 1. Primary (Xcode 15–26+): XCAXClient_iOS.activeForegroundApplications returns
        //    [XCUIApplication] resolved for both tracked and untracked focused PIDs.
        if axClient.responds(to: activeForegroundAppsSel),
           let foregroundApps = axClient.perform(activeForegroundAppsSel)?.takeUnretainedValue() as? [AnyObject]
        {
            for item in foregroundApps {
                guard let obj = item as? NSObject,
                      obj.responds(to: bundleIdSel),
                      let bundleId = obj.perform(bundleIdSel)?.takeUnretainedValue() as? String,
                      !bundleId.isEmpty,
                      !results.contains(bundleId)
                else {
                    continue
                }
                results.append(bundleId)
            }
            if !results.isEmpty {
                return results
            }
        }

        // 2. Fallback via XCAXClient_iOS.activeApplications + XCUIDevice.applicationMonitor
        guard axClient.responds(to: activeAppsSel),
              sharedDevice.responds(to: appMonitorSel),
              let monitorObj = sharedDevice.perform(appMonitorSel)?.takeUnretainedValue() as? NSObject,
              let procMethod = class_getInstanceMethod(type(of: monitorObj), processWithPidSel),
              let activeApps = axClient.perform(activeAppsSel)?.takeUnretainedValue() as? [AnyObject]
        else {
            return results
        }

        typealias PidFn = @convention(c) (AnyObject, Selector) -> Int32
        typealias ProcFn = @convention(c) (NSObject, Selector, Int32) -> Unmanaged<NSObject>?
        let procImp = unsafeBitCast(method_getImplementation(procMethod), to: ProcFn.self)

        for item in activeApps {
            guard item.responds(to: pidSel),
                  let pidMethod = class_getInstanceMethod(type(of: item), pidSel)
            else {
                continue
            }
            let pidImp = unsafeBitCast(method_getImplementation(pidMethod), to: PidFn.self)
            let pid = pidImp(item, pidSel)
            guard pid > 0,
                  let proc = procImp(monitorObj, processWithPidSel, pid)?.takeUnretainedValue(),
                  proc.responds(to: bundleIdSel),
                  let bundleId = proc.perform(bundleIdSel)?.takeUnretainedValue() as? String,
                  !bundleId.isEmpty,
                  !results.contains(bundleId)
            else {
                continue
            }
            results.append(bundleId)
        }
        return results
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
            if afterPrefix.hasSuffix("-default") {
                let candidate = String(afterPrefix.dropLast("-default".count))
                if candidate.contains(".") && !out.contains(candidate) {
                    out.append(candidate)
                }
            } else {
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

    // MARK: - SpringBoard Partitioning & Keyboard Extraction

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

    private func hasFocusInSubtree(_ node: IosUiNode) -> Bool {
        if node.isVisible && node.hasFocus {
            return true
        }
        for child in node.children {
            if hasFocusInSubtree(child) {
                return true
            }
        }
        return false
    }

    // MARK: - Coordinate Mapping & Display Metrics

    private func screenCoordinate(atPt point: CGPoint, metrics: ScreenMetrics) -> XCUICoordinate {
        let baseFrame = springboard.frame
        let origin = isFiniteRect(baseFrame) ? baseFrame.origin : .zero
        var mappedPoint = point
        if isFiniteRect(baseFrame), let rotation = metrics.rotation, rotation != 0 {
            let sbIsPortrait = baseFrame.height >= baseFrame.width
            let needsInversion = (sbIsPortrait && metrics.widthPt > metrics.heightPt) || rotation == 180
            if needsInversion {
                let inverted = OrientationGeometry.toSpringboardPortraitPt(
                    pointPt: IosPointPt(x: Double(point.x), y: Double(point.y)),
                    appWidthPt: metrics.widthPt,
                    appHeightPt: metrics.heightPt,
                    rotationDegrees: rotation
                )
                mappedPoint = CGPoint(x: inverted.x, y: inverted.y)
            }
        }
        return springboard
            .coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: mappedPoint.x - origin.x, dy: mappedPoint.y - origin.y))
    }

    private func readScreenMetrics(allowSpringboardFallback: Bool = true) throws -> ScreenMetrics {
        let windowScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first

        let validSbSize: CGSize?
        if allowSpringboardFallback {
            let sbFrame = springboard.frame
            validSbSize = (isFiniteRect(sbFrame) && sbFrame.width > 1 && sbFrame.height > 1)
                ? sbFrame.size
                : nil
        } else {
            validSbSize = nil
        }

        let scale: Double
        let rawSizePt: CGSize

        if let windowScene {
            scale = Double(windowScene.screen.scale)
            rawSizePt = windowScene.screen.bounds.size
        } else {
            let mainScreen = UIScreen.main
            scale = Double(mainScreen.scale)
            if let validSbSize {
                rawSizePt = validSbSize
            } else {
                rawSizePt = mainScreen.bounds.size
            }
        }

        guard scale.isFinite, scale > 0,
              rawSizePt.width.isFinite, rawSizePt.width > 1,
              rawSizePt.height.isFinite, rawSizePt.height > 1
        else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable from UIWindowScene/UIScreen."
            )
        }

        var widthPt = Double(rawSizePt.width)
        var heightPt = Double(rawSizePt.height)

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

        let rotation = OrientationGeometry.clockwiseRotationDegrees(
            deviceOrientationRaw: deviceOrientation.rawValue
        )

        return ScreenMetrics(
            widthPt: widthPt,
            heightPt: heightPt,
            scale: scale,
            rotation: rotation
        )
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
        recordTransientObservations(
            activeBundleId: ctx.activeBundleId,
            keyboardVisible: ctx.keyboardVisible,
            bannerTexts: ctx.bannerTexts,
            epochMs: epochMs
        )
    }

    private func recordTransientObservations(
        activeBundleId: String?,
        keyboardVisible: Bool,
        bannerTexts: [String],
        epochMs: Int64
    ) {
        let nowUptime = ProcessInfo.processInfo.systemUptime
        evictExpiredEvents(nowUptime: nowUptime)

        if let prev = lastKeyboardVisible, prev != keyboardVisible {
            let kind = keyboardVisible ? "keyboard_shown" : "keyboard_hidden"
            appendEvent(
                kind: kind,
                pkg: activeBundleId,
                text: "",
                epochMs: epochMs,
                nowUptime: nowUptime,
                allowEmptyText: true
            )
        }
        lastKeyboardVisible = keyboardVisible

        var currentBanners: Set<String> = []
        var seenBanners: Set<String> = []
        for bannerText in bannerTexts {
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
}
