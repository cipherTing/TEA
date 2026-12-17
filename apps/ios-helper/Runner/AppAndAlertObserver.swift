import CoreGraphics
import Foundation
import TeaIosCore
import XCTest

internal struct ScreenMetrics: Sendable {
    let widthPt: Double
    let heightPt: Double
    let scale: Double
    let widthPx: Int
    let heightPx: Int
    let rotation: Int?

    var sizePt: IosSizePt { IosSizePt(width: widthPt, height: heightPt) }
}

internal struct SnapshotContext {
    let metrics: ScreenMetrics
    let activeBundleId: String
    let windows: [IosWindowSnapshot]
    let keyboardVisible: Bool?
    let truncation: TreeTruncationInfo?
    let axElementsByUid: [String: AnyObject]
}

internal struct LightStateObservation {
    let activeBundleId: String?
    let keyboardVisible: Bool
    let sampledKeyboardVisible: Bool?
    /// `nil` whenever `includeBanners == false` or device is locked.
    let bannerTexts: [String]?
    let locked: Bool
}

/// Observes display metrics, honest foreground application identity, accessibility readiness,
/// SpringBoard alert overlays, native multi-`UIWindow` hierarchies (preserving all non-empty
/// layers), and lock-screen state over `TEAWDABridge`.
@MainActor
internal final class AppAndAlertObserver {
    private let snapshotEngine: SnapshotEngine
    private var lastObservedKeyboardVisible: Bool = false

    init(snapshotEngine: SnapshotEngine) {
        self.snapshotEngine = snapshotEngine
    }

    func resetTransientState() {
        lastObservedKeyboardVisible = false
        TEAWDABridge.clearLastForeground()
    }

    // MARK: - Lock-Screen Guard & Readiness

    func ensureDeviceUnlocked() throws {
        if TEAWDABridge.isScreenLocked() {
            throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
        }
    }

    func checkAccessibilityReadiness(targetBundleId: String?) throws -> AccessibilityReadinessResponse {
        try ensureDeviceUnlocked()
        var activeBundleId: NSString? = nil
        var detail: NSString? = nil
        let ready = TEAWDABridge.checkAccessibilityReadiness(
            forTargetBundleId: targetBundleId,
            outBundleId: &activeBundleId,
            outDetail: &detail
        )
        return AccessibilityReadinessResponse(
            ok: true,
            ready: ready,
            app: activeBundleId as String?,
            detail: ready ? nil : (detail as String?)
        )
    }

    // MARK: - Display Metrics

    func readScreenMetrics(knownSnapshotSize: CGSize? = nil, activePid: Int32 = 0) throws -> ScreenMetrics {
        let raw: TEAWDADisplayMetrics
        do {
            raw = try TEAWDABridge.displayMetrics(
                withKnownSnapshotSize: knownSnapshotSize ?? .zero,
                activePid: activePid
            )
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable (\(shortName))."
            )
        }
        return ScreenMetrics(
            widthPt: raw.widthPt,
            heightPt: raw.heightPt,
            scale: raw.scale,
            widthPx: raw.widthPx,
            heightPx: raw.heightPx,
            rotation: OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: raw.interfaceOrientation)
        )
    }

    // MARK: - Lightweight State Observation

    func captureLightStateObservation(includeBanners: Bool = false) throws -> LightStateObservation {
        if TEAWDABridge.isScreenLocked() {
            lastObservedKeyboardVisible = false
            return LightStateObservation(
                activeBundleId: nil,
                keyboardVisible: false,
                sampledKeyboardVisible: false,
                bannerTexts: nil,
                locked: true
            )
        }

        let bannerTexts = includeBanners ? TEAWDABridge.springBoardNotificationBannerTexts() : nil
        let activeBundleId = TEAWDABridge.foregroundBundleId()
        return LightStateObservation(
            activeBundleId: activeBundleId,
            keyboardVisible: lastObservedKeyboardVisible,
            sampledKeyboardVisible: nil,
            bannerTexts: bannerTexts,
            locked: false
        )
    }

    // MARK: - Full & Filtered Snapshot Capture & Multi-Window Merging

    func captureSnapshotContext(
        includeSystem: Bool,
        windowFilter: Set<String>? = nil
    ) throws -> SnapshotContext {
        if TEAWDABridge.isScreenLocked() {
            lastObservedKeyboardVisible = false
            throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
        }

        let resolution = TEAWDABridge.resolveForegroundApp()
        guard let initialActive = resolution.activeApp else {
            throw HelperCommandError(
                code: .appNotReady,
                message: "No foreground application is currently reporting accessibility readiness."
            )
        }

        var metrics = try readScreenMetrics(knownSnapshotSize: nil, activePid: initialActive.pid)
        var screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)

        // Capture SpringBoard ONLY when:
        // 1. `includeSystem == true`, OR
        // 2. SpringBoard is the active foreground app (Home Screen or demoting TCC alert), OR
        // 3. O(1) center-screen hit-test confirms SpringBoard covers screen center (non-demoting TCC alert).
        let isSpringBoardActive = (initialActive.bundleId == SnapshotPolicy.springboardBundleId)
        let needsSpringBoardSnapshot = includeSystem || isSpringBoardActive || TEAWDABridge.isSpringBoardCoveringCenter(
            portraitWidthPt: min(metrics.widthPt, metrics.heightPt),
            portraitHeightPt: max(metrics.widthPt, metrics.heightPt)
        )

        var sbSnapshot: (any XCUIElementSnapshot)? = nil
        var convertedSbNode: IosUiNode? = nil
        var sbState = SnapshotEngine.ConversionState()
        var sbOwnerPid: Int32? = nil

        if needsSpringBoardSnapshot {
            let sbStart = Date()
            let capturedSb: any XCUIElementSnapshot
            do {
                capturedSb = try TEAWDABridge.captureSpringBoardSnapshot()
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: SnapshotPolicy.springboardBundleId,
                    role: .springBoard,
                    timeoutSec: 4.0,
                    elapsedSec: Date().timeIntervalSince(sbStart)
                )
            }
            sbSnapshot = capturedSb
            let rawSbPid = TEAWDABridge.processIdentifierForSnapshot(capturedSb)
            sbOwnerPid = rawSbPid > 0 ? rawSbPid : nil

            // C7 fix: give post-capture conversion a fresh local budget so a slow AX IPC never discards
            // an already-captured snapshot.
            convertedSbNode = snapshotEngine.convertSnapshot(
                capturedSb,
                depth: 0,
                state: &sbState,
                deadline: Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec),
                parentOwnerPid: sbOwnerPid
            )
            if metrics.rotation == nil {
                metrics = try readScreenMetrics(knownSnapshotSize: capturedSb.frame.size, activePid: initialActive.pid)
                screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
            }
        }

        let initialSbPartition: SpringBoardPartition? = convertedSbNode.map(WindowPartitioner.partitionSpringBoardNode)

        // Promote underlying regular app ONLY when SpringBoard actually displays a blocking alert/sheet/dialog.
        var effectiveActive = initialActive
        if effectiveActive.bundleId == SnapshotPolicy.springboardBundleId {
            let hasBlockingOverlay = !(initialSbPartition?.blockingOverlays.isEmpty ?? true)
            if hasBlockingOverlay, let underlying = resolution.fallbackRegularApp {
                var detail: NSString? = nil
                if TEAWDABridge.checkResponsive(
                    forAxElement: underlying.axElement,
                    pid: underlying.pid,
                    bundleId: underlying.bundleId,
                    detail: &detail
                ) {
                    effectiveActive = underlying
                    if underlying.pid > 0 {
                        TEAWDABridge.recordForegroundBundleId(
                            underlying.bundleId,
                            pid: underlying.pid,
                            axElement: underlying.axElement
                        )
                    }
                    metrics = try readScreenMetrics(knownSnapshotSize: sbSnapshot?.frame.size, activePid: underlying.pid)
                    screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
                }
            } else if !hasBlockingOverlay {
                TEAWDABridge.clearLastForeground()
            }
        }

        var allWindows: [IosWindowSnapshot] = []
        var alertWindows: [IosWindowSnapshot] = []
        var systemChromeWindows: [IosWindowSnapshot] = []
        var appState = SnapshotEngine.ConversionState()

        if effectiveActive.bundleId != SnapshotPolicy.springboardBundleId {
            if let sbPartition = initialSbPartition {
                appendSpringBoardOverlays(
                    from: sbPartition,
                    sbOwnerPid: sbOwnerPid,
                    includeSystemChrome: includeSystem,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    systemChromeWindows: &systemChromeWindows
                )
            }

            let appWindows: [IosWindowSnapshot]
            if let windowFilter {
                appWindows = try captureFilteredAppWindows(
                    for: effectiveActive,
                    hasBlockingAlert: !alertWindows.isEmpty,
                    windowFilter: windowFilter,
                    metrics: &metrics,
                    screenRectPt: &screenRectPt,
                    appState: &appState
                )
            } else {
                appWindows = try captureFullAppWindows(
                    for: effectiveActive,
                    hasBlockingAlert: !alertWindows.isEmpty,
                    metrics: &metrics,
                    screenRectPt: &screenRectPt,
                    appState: &appState
                )
            }
            allWindows.append(contentsOf: appWindows)
        } else {
            let sbPartition: SpringBoardPartition?
            if let existing = initialSbPartition, sbState.truncation == nil {
                sbPartition = existing
            } else if let sbSnapshot {
                sbState.truncation = nil
                let homeNode = snapshotEngine.convertSnapshot(
                    sbSnapshot,
                    depth: 0,
                    state: &appState,
                    deadline: Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec),
                    parentOwnerPid: sbOwnerPid
                )
                sbPartition = homeNode.map(WindowPartitioner.partitionSpringBoardNode)
            } else {
                sbPartition = nil
            }

            if let sbPartition {
                appendSpringBoardOverlays(
                    from: sbPartition,
                    sbOwnerPid: sbOwnerPid,
                    includeSystemChrome: false,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    systemChromeWindows: &systemChromeWindows
                )
                if let homeRoot = sbPartition.chromeRoot,
                   alertWindows.isEmpty || WindowPartitioner.hasMeaningfulContent(in: homeRoot)
                {
                    let homeWindows = WindowPartitioner.splitApplicationWindows(
                        from: homeRoot,
                        appId: SnapshotPolicy.springboardBundleId,
                        ownerPid: sbOwnerPid,
                        screenRectPt: screenRectPt,
                        hasBlockingAlert: !alertWindows.isEmpty
                    )
                    allWindows.append(contentsOf: homeWindows)
                }
            }
        }

        allWindows.append(contentsOf: alertWindows)
        allWindows.append(contentsOf: systemChromeWindows)
        allWindows = WindowPartitioner.applyWindowFilter(allWindows, filter: windowFilter)

        let truncation = appState.truncation ?? sbState.truncation
        // C7 guard: never return HTTP 200 empty or all-filtered tree when app conversion timed out without producing any expanded window.
        // Only treat an all-filtered tree as timed out when the active app conversion itself timed out (not a background SpringBoard chrome timeout).
        let appTimedOut = appState.truncation?.reason == "timeout"
        if allWindows.isEmpty || (appTimedOut && allWindows.allSatisfy(\.isFiltered)) {
            let timedOut = allWindows.isEmpty ? (truncation?.reason == "timeout") : appTimedOut
            throw HelperCommandError(
                code: timedOut ? .timeout : .internalError,
                message: timedOut
                    ? "Timed out converting UI hierarchy snapshot for '\(effectiveActive.bundleId)'."
                    : "UI hierarchy snapshot for '\(effectiveActive.bundleId)' produced no windows."
            )
        }

        let observedKeyboardInCaptured = WindowPartitioner.hasVisibleKeyboard(
            in: allWindows,
            screenWidthPt: metrics.widthPt,
            screenHeightPt: metrics.heightPt
        )
        let sampledKeyboardVisible: Bool?
        if windowFilter != nil {
            if observedKeyboardInCaptured {
                lastObservedKeyboardVisible = true
                sampledKeyboardVisible = true
            } else {
                // Never falsely reset keyboard visibility to false just because the keyboard window was filtered out.
                sampledKeyboardVisible = nil
            }
        } else {
            lastObservedKeyboardVisible = observedKeyboardInCaptured
            sampledKeyboardVisible = observedKeyboardInCaptured
        }

        var axElements = sbState.axElementsByUid
        for (uid, axEl) in appState.axElementsByUid {
            axElements[uid] = axEl
        }

        return SnapshotContext(
            metrics: metrics,
            activeBundleId: effectiveActive.bundleId,
            windows: allWindows,
            keyboardVisible: sampledKeyboardVisible,
            truncation: truncation,
            axElementsByUid: axElements
        )
    }

    private func captureFullAppWindows(
        for active: TEAWDAAxAppEntry,
        hasBlockingAlert: Bool,
        metrics: inout ScreenMetrics,
        screenRectPt: inout IosRectPt,
        appState: inout SnapshotEngine.ConversionState
    ) throws -> [IosWindowSnapshot] {
        let appStart = Date()
        let appSnap: any XCUIElementSnapshot
        do {
            appSnap = try TEAWDABridge.captureSnapshot(
                forAxElement: active.axElement,
                bundleId: active.bundleId
            )
        } catch {
            throw Self.mapSnapshotError(
                error,
                bundleId: active.bundleId,
                role: .app,
                timeoutSec: 4.0,
                elapsedSec: Date().timeIntervalSince(appStart)
            )
        }

        if metrics.rotation == nil {
            metrics = try readScreenMetrics(knownSnapshotSize: appSnap.frame.size, activePid: active.pid)
            screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
        }

        let appOwnerPid: Int32? = active.pid > 0 ? active.pid : nil
        guard let converted = snapshotEngine.convertSnapshot(
            appSnap,
            depth: 0,
            state: &appState,
            deadline: Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec),
            parentOwnerPid: appOwnerPid
        ) else {
            return []
        }
        return WindowPartitioner.splitApplicationWindows(
            from: converted,
            appId: active.bundleId,
            ownerPid: appOwnerPid,
            screenRectPt: screenRectPt,
            hasBlockingAlert: hasBlockingAlert
        )
    }

    private func captureFilteredAppWindows(
        for active: TEAWDAAxAppEntry,
        hasBlockingAlert: Bool,
        windowFilter: Set<String>,
        metrics: inout ScreenMetrics,
        screenRectPt: inout IosRectPt,
        appState: inout SnapshotEngine.ConversionState
    ) throws -> [IosWindowSnapshot] {
        let shallowStart = Date()
        let shallowSnap: any XCUIElementSnapshot
        do {
            shallowSnap = try TEAWDABridge.captureShallowSnapshot(
                forAxElement: active.axElement,
                bundleId: active.bundleId,
                maxDepth: 2
            )
        } catch {
            throw Self.mapSnapshotError(
                error,
                bundleId: active.bundleId,
                role: .app,
                timeoutSec: 4.0,
                elapsedSec: Date().timeIntervalSince(shallowStart)
            )
        }

        if metrics.rotation == nil {
            metrics = try readScreenMetrics(knownSnapshotSize: shallowSnap.frame.size, activePid: active.pid)
            screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
        }

        let rawChildren = shallowSnap.children
        let allChildrenAreWindows = !rawChildren.isEmpty && rawChildren.allSatisfy { $0.elementType == .window }
        guard allChildrenAreWindows else {
            return try captureFullAppWindows(
                for: active,
                hasBlockingAlert: hasBlockingAlert,
                metrics: &metrics,
                screenRectPt: &screenRectPt,
                appState: &appState
            )
        }

        let viewport = screenRectPt.isEmpty ? nil : screenRectPt
        let appOwnerPid: Int32? = active.pid > 0 ? active.pid : nil
        let rawAppCtx = TEAWDABridge.windowContextIDForSnapshot(shallowSnap)
        let appRootCtx: Int64? = rawAppCtx > 0 ? rawAppCtx : nil

        var shallowState = SnapshotEngine.ConversionState()
        let shallowDeadline = Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec)

        struct ShallowWindowCandidate {
            let rawIdx: Int
            let rawSnap: any XCUIElementSnapshot
            let shallowNode: IosUiNode
        }

        var candidates: [ShallowWindowCandidate] = []
        candidates.reserveCapacity(rawChildren.count)
        for (rawIdx, rawWinSnap) in rawChildren.enumerated() {
            guard let shallowNode = snapshotEngine.convertSnapshot(
                rawWinSnap,
                depth: 1,
                state: &shallowState,
                deadline: shallowDeadline,
                parentWindowContextID: appRootCtx,
                parentOwnerPid: appOwnerPid
            ) else {
                continue
            }
            if WindowPartitioner.hasShallowVisibleContent(in: shallowNode, viewport: viewport) {
                candidates.append(ShallowWindowCandidate(rawIdx: rawIdx, rawSnap: rawWinSnap, shallowNode: shallowNode))
            }
        }

        guard !candidates.isEmpty else {
            return try captureFullAppWindows(
                for: active,
                hasBlockingAlert: hasBlockingAlert,
                metrics: &metrics,
                screenRectPt: &screenRectPt,
                appState: &appState
            )
        }

        let isSingleWindow = candidates.count == 1
        let descriptors = WindowPartitioner.assignStableWindowIds(
            candidates.map { candidate in
                let win = candidate.shallowNode
                let bounds = !win.frame.isEmpty ? win.frame : screenRectPt
                let isFocused = isSingleWindow
                    ? !hasBlockingAlert
                    : (!hasBlockingAlert && win.isMainWindow)
                return IosWindowSnapshot(
                    appId: active.bundleId,
                    type: .app,
                    layer: 1 + candidate.rawIdx,
                    boundsPt: bounds,
                    focused: isFocused,
                    ownerPid: win.ownerPid ?? appOwnerPid,
                    windowContextID: win.windowContextID ?? appRootCtx,
                    root: win
                )
            }
        )

        var remainingConversionBudgetSec = SnapshotPolicy.activeAppBudgetSec
        var results: [IosWindowSnapshot] = []
        results.reserveCapacity(candidates.count)

        for idx in candidates.indices.reversed() {
            let candidate = candidates[idx]
            var descriptor = descriptors[idx]
            guard let assignedId = descriptor.id, windowFilter.contains(assignedId) else {
                descriptor.isFiltered = true
                descriptor.root = IosUiNode(
                    elementType: "Window",
                    appId: active.bundleId,
                    frame: descriptor.boundsPt ?? screenRectPt,
                    ownerPid: descriptor.ownerPid,
                    windowContextID: descriptor.windowContextID,
                    isMainWindow: candidate.shallowNode.isMainWindow,
                    children: []
                )
                results.append(descriptor)
                continue
            }

            // Respect global node and conversion budgets before issuing another per-window AX IPC,
            // while using `continue` so subsequent non-matching windows still emit filtered placeholders.
            if appState.nodeCount >= SnapshotPolicy.maxTreeNodes {
                appState.recordTruncation(reason: "nodes")
                continue
            }
            if remainingConversionBudgetSec <= 0 {
                appState.recordTruncation(reason: "timeout")
                continue
            }

            guard let winAx = TEAWDABridge.axElementForSnapshot(candidate.rawSnap) else {
                var fallbackState = SnapshotEngine.ConversionState()
                let fullWindows = try captureFullAppWindows(
                    for: active,
                    hasBlockingAlert: hasBlockingAlert,
                    metrics: &metrics,
                    screenRectPt: &screenRectPt,
                    appState: &fallbackState
                )
                appState = fallbackState
                return fullWindows
            }

            let winStart = Date()
            let winSnap: any XCUIElementSnapshot
            do {
                winSnap = try TEAWDABridge.captureWindowSnapshot(
                    forAxElement: winAx,
                    bundleId: active.bundleId
                )
            } catch {
                let kind = SnapshotPolicy.classifySnapshotError(from: error)
                if kind == .timeout || kind == .appNotReady {
                    throw Self.mapSnapshotError(
                        error,
                        bundleId: active.bundleId,
                        role: .app,
                        timeoutSec: 4.0,
                        elapsedSec: Date().timeIntervalSince(winStart)
                    )
                }
                // Window closed between shallow enumeration and single-window snapshot; omit disappeared window.
                continue
            }

            let convertStartUptime = ProcessInfo.processInfo.systemUptime
            let winDeadline = Date().addingTimeInterval(max(0.0, remainingConversionBudgetSec))
            let convertedWin = snapshotEngine.convertSnapshot(
                winSnap,
                depth: 0,
                state: &appState,
                deadline: winDeadline,
                parentWindowContextID: descriptor.windowContextID,
                parentOwnerPid: descriptor.ownerPid ?? appOwnerPid
            )
            let convertElapsedSec = max(0.0, ProcessInfo.processInfo.systemUptime - convertStartUptime)
            remainingConversionBudgetSec = max(0.0, remainingConversionBudgetSec - convertElapsedSec)
            if let convertedWin {
                descriptor.isFiltered = false
                descriptor.root = convertedWin
                if !convertedWin.frame.isEmpty {
                    descriptor.boundsPt = convertedWin.frame
                }
                results.append(descriptor)
            }
        }

        if results.isEmpty {
            if appState.truncation?.reason == "timeout" {
                return []
            }
            var fallbackState = SnapshotEngine.ConversionState()
            let fullWindows = try captureFullAppWindows(
                for: active,
                hasBlockingAlert: hasBlockingAlert,
                metrics: &metrics,
                screenRectPt: &screenRectPt,
                appState: &fallbackState
            )
            appState = fallbackState
            return fullWindows
        }

        results.reverse()
        return results
    }

    // MARK: - Error Classification

    internal static func mapSnapshotError(
        _ error: Error,
        bundleId: String,
        role: SnapshotTargetRole,
        timeoutSec: TimeInterval? = nil,
        elapsedSec: TimeInterval? = nil
    ) -> HelperCommandError {
        let kind = SnapshotPolicy.classifySnapshotError(from: error)
        let errorName = SnapshotPolicy.extractShortErrorName(from: error)
        let message = SnapshotPolicy.formatSnapshotErrorMessage(
            role: role,
            bundleId: bundleId,
            kind: kind,
            timeoutSec: timeoutSec,
            elapsedSec: elapsedSec,
            errorName: errorName
        )
        switch kind {
        case .appNotReady: return HelperCommandError(code: .appNotReady, message: message)
        case .timeout: return HelperCommandError(code: .timeout, message: message)
        case .internalError: return HelperCommandError(code: .internalError, message: message)
        }
    }

    private func appendSpringBoardOverlays(
        from partition: SpringBoardPartition,
        sbOwnerPid: Int32?,
        includeSystemChrome: Bool,
        screenRectPt: IosRectPt,
        alertWindows: inout [IosWindowSnapshot],
        systemChromeWindows: inout [IosWindowSnapshot]
    ) {
        for overlay in partition.blockingOverlays {
            alertWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 100,
                    boundsPt: overlay.screenFramePt.isEmpty ? nil : overlay.screenFramePt,
                    focused: true,
                    ownerPid: overlay.node.ownerPid ?? sbOwnerPid,
                    windowContextID: overlay.node.windowContextID,
                    root: overlay.node
                )
            )
        }
        if includeSystemChrome, let chromeRoot = partition.chromeRoot {
            let chromeCtx = chromeRoot.windowContextID ?? chromeRoot.children.compactMap(\.windowContextID).first
            systemChromeWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 80,
                    boundsPt: screenRectPt,
                    focused: false,
                    ownerPid: chromeRoot.ownerPid ?? sbOwnerPid,
                    windowContextID: chromeCtx,
                    root: chromeRoot
                )
            )
        }
    }
}
