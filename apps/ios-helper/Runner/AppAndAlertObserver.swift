import CoreGraphics
import Foundation
import TeaIosCore
import UIKit
import XCTest

internal struct ScreenMetrics: Sendable {
    let widthPt: Double
    let heightPt: Double
    let scale: Double
    let widthPx: Int
    let heightPx: Int
    let rotation: Int?

    var sizePt: IosSizePt {
        IosSizePt(width: widthPt, height: heightPt)
    }
}

internal struct SnapshotContext {
    let metrics: ScreenMetrics
    let activeBundleId: String
    let windows: [IosWindowSnapshot]
    let keyboardVisible: Bool
    let bannerTexts: [String]
    let truncation: TreeTruncationInfo?
}

internal struct LightStateObservation {
    let activeBundleId: String?
    let keyboardVisible: Bool
    let sampledKeyboardVisible: Bool?
    let bannerTexts: [String]
    let locked: Bool
}

/// Observes display metrics, honest foreground application identity, accessibility readiness,
/// multi-process system alert overlays (including iOS 18+ `ContactsUI.LimitedAccessPromptView`),
/// and runtime lock-screen state — delegating all low-level XCTest/AX calls to `TEAWDABridge`.
@MainActor
internal final class AppAndAlertObserver {
    private static let activeAppSnapshotTimeoutSec: TimeInterval = 4.0
    private static let springboardSnapshotTimeoutSec: TimeInterval = 2.0
    private static let springboardFrameTimeoutSec: TimeInterval = 1.5

    private let snapshotEngine: SnapshotEngine
    private var cachedDisplayBaseline: DisplayBaseline?
    private var lastObservedKeyboardVisible: Bool = false

    init(snapshotEngine: SnapshotEngine) {
        self.snapshotEngine = snapshotEngine
    }

    func resetTransientState() {
        lastObservedKeyboardVisible = false
        TEAWDABridge.resetCachedReadinessState()
    }

    // MARK: - Lock-Screen Guard

    /// Throws `.deviceLocked` if the screen is locked (`fb_isScreenLocked || !isProtectedDataAvailable`).
    /// Full SpringBoard CoverSheet / lock-screen marker inspection still runs inside `captureSnapshotContext`
    /// reusing the already-captured SpringBoard snapshot with zero extra XPC queries.
    func ensureDeviceUnlocked() throws {
        if isDeviceLockedLight() {
            throw HelperCommandError(
                code: .deviceLocked,
                message: "Device is locked. Unlock the device before performing UI observation or actions."
            )
        }
    }

    /// O(1) lock-screen check suitable for `/state`, `/accessibility_ready`, and coordinate/key actions.
    func isDeviceLockedLight() -> Bool {
        TEAWDABridge.isScreenLocked()
    }

    // MARK: - Accessibility Readiness Check

    /// Non-blocking accessibility readiness check for `targetBundleId` (or the current foreground app when nil).
    func checkAccessibilityReadiness(targetBundleId: String?) throws -> AccessibilityReadinessResponse {
        try ensureDeviceUnlocked()
        let result = TEAWDABridge.checkAccessibilityReadiness(forTargetBundleId: targetBundleId)
        return AccessibilityReadinessResponse(
            ok: true,
            ready: result.isReady,
            app: result.activeBundleId,
            detail: result.isReady ? nil : result.detail
        )
    }

    // MARK: - Display Metrics

    func readScreenMetrics(
        allowSpringboardFallback: Bool = true,
        knownSpringboardSize: CGSize? = nil
    ) throws -> ScreenMetrics {
        let liveSbSizePt: IosSizePt?
        if let known = knownSpringboardSize,
           known.width.isFinite, known.width > 1,
           known.height.isFinite, known.height > 1
        {
            liveSbSizePt = IosSizePt(width: Double(known.width), height: Double(known.height))
        } else if allowSpringboardFallback && cachedDisplayBaseline == nil {
            let sbFrame: CGRect
            do {
                sbFrame = try TEAWDABridge.springBoardFrame(withTimeout: Self.springboardFrameTimeoutSec).cgRectValue
            } catch {
                let nsErr = error as NSError
                let descriptions = SnapshotPolicy.errorDescriptions(from: error)
                let kind = SnapshotPolicy.classifySnapshotError(
                    descriptions: descriptions,
                    domain: nsErr.domain,
                    code: nsErr.code
                )
                let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                if kind == .timeout {
                    throw HelperCommandError(
                        code: .timeout,
                        message: "System UI (SpringBoard) did not return display metrics within \(String(format: "%.1fs", Self.springboardFrameTimeoutSec)) (\(shortName))."
                    )
                }
                throw HelperCommandError(
                    code: .displayMetricsUnavailable,
                    message: "Failed to read SpringBoard display frame (\(shortName))."
                )
            }
            guard isFiniteRect(sbFrame), sbFrame.width > 1, sbFrame.height > 1 else {
                throw HelperCommandError(
                    code: .displayMetricsUnavailable,
                    message: "SpringBoard returned an invalid display frame (\(sbFrame))."
                )
            }
            liveSbSizePt = IosSizePt(width: Double(sbFrame.width), height: Double(sbFrame.height))
        } else {
            liveSbSizePt = nil
        }

        let mainScreen = UIScreen.main
        let nativeSize = mainScreen.nativeBounds.size
        let nativeBoundsPx: IosSizePt? =
            (nativeSize.width.isFinite && nativeSize.width > 1 && nativeSize.height.isFinite && nativeSize.height > 1)
                ? IosSizePt(width: Double(nativeSize.width), height: Double(nativeSize.height))
                : nil
        let nativeScale = Double(mainScreen.nativeScale)

        let resolved = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: liveSbSizePt,
            cachedBaseline: cachedDisplayBaseline,
            nativeBoundsPx: nativeBoundsPx,
            nativeScale: nativeScale,
            deviceOrientationRaw: XCUIDevice.shared.orientation.rawValue
        )

        if liveSbSizePt != nil {
            cachedDisplayBaseline = DisplayBaseline(
                portraitShortPt: resolved.portraitShortPt,
                portraitLongPt: resolved.portraitLongPt,
                scale: resolved.scale,
                portraitShortPx: resolved.portraitShortPx,
                portraitLongPx: resolved.portraitLongPx,
                lastObservedLandscape: resolved.isLandscape
            )
        } else if let existing = cachedDisplayBaseline, resolved.rotation != nil {
            cachedDisplayBaseline = DisplayBaseline(
                portraitShortPt: existing.portraitShortPt,
                portraitLongPt: existing.portraitLongPt,
                scale: existing.scale,
                portraitShortPx: existing.portraitShortPx,
                portraitLongPx: existing.portraitLongPx,
                lastObservedLandscape: resolved.isLandscape
            )
        }

        return ScreenMetrics(
            widthPt: resolved.widthPt,
            heightPt: resolved.heightPt,
            scale: resolved.scale,
            widthPx: resolved.widthPx,
            heightPx: resolved.heightPx,
            rotation: resolved.rotation
        )
    }

    // MARK: - Lightweight State Observation

    func captureLightStateObservation(includeBanners: Bool = false) throws -> LightStateObservation {
        if isDeviceLockedLight() {
            lastObservedKeyboardVisible = false
            return LightStateObservation(
                activeBundleId: nil,
                keyboardVisible: false,
                sampledKeyboardVisible: false,
                bannerTexts: [],
                locked: true
            )
        }

        if includeBanners {
            let sbSnapshot: any XCUIElementSnapshot
            do {
                sbSnapshot = try TEAWDABridge.captureSpringBoardSnapshot(
                    withTimeout: Self.springboardSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: SnapshotPolicy.springboardBundleId,
                    role: .springBoard,
                    timeoutSec: Self.springboardSnapshotTimeoutSec
                )
            }
            let sbDeadline = Date().addingTimeInterval(0.4)
            var sbState = SnapshotEngine.ConversionState()
            let convertedSbNode: IosUiNode? = snapshotEngine.convertSnapshot(
                sbSnapshot,
                depth: 0,
                state: &sbState,
                deadline: sbDeadline,
                parentWindowContextID: nil
            )
            if let convertedSbNode, WindowPartitioner.containsLockScreenMarker(in: convertedSbNode) {
                lastObservedKeyboardVisible = false
                return LightStateObservation(
                    activeBundleId: nil,
                    keyboardVisible: false,
                    sampledKeyboardVisible: false,
                    bannerTexts: [],
                    locked: true
                )
            }
            let metrics = try readScreenMetrics(knownSpringboardSize: sbSnapshot.frame.size)
            let activeBundleId = resolveForegroundBundleId()
            var bannerTexts: [String] = []
            var sbHasKeyboard = false
            if let convertedSbNode {
                let partition = WindowPartitioner.partitionSpringBoardNode(
                    convertedSbNode,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
                sbHasKeyboard = !partition.keyboards.isEmpty
                for banner in partition.banners {
                    let text = WindowPartitioner.extractReadableText(from: banner.node)
                    if !text.isEmpty && !bannerTexts.contains(text) {
                        bannerTexts.append(text)
                    }
                }
            }
            if sbHasKeyboard {
                lastObservedKeyboardVisible = true
            }
            let sampledKeyboardVisible: Bool? = sbHasKeyboard ? true : nil
            return LightStateObservation(
                activeBundleId: activeBundleId,
                keyboardVisible: lastObservedKeyboardVisible,
                sampledKeyboardVisible: sampledKeyboardVisible,
                bannerTexts: bannerTexts,
                locked: false
            )
        }

        let activeBundleId = resolveForegroundBundleId()
        return LightStateObservation(
            activeBundleId: activeBundleId,
            keyboardVisible: lastObservedKeyboardVisible,
            sampledKeyboardVisible: nil,
            bannerTexts: [],
            locked: false
        )
    }

    // MARK: - Full Snapshot Capture & Multi-Process Window Merging

    func captureSnapshotContext(
        includeSystem: Bool,
        targetBundleId: String? = nil
    ) async throws -> SnapshotContext {
        if isDeviceLockedLight() {
            lastObservedKeyboardVisible = false
            throw HelperCommandError(
                code: .deviceLocked,
                message: "Device is locked. Unlock the device before capturing UI hierarchy."
            )
        }

        let normalizedTarget = targetBundleId
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }

        // Fast-fail accessibility readiness guard BEFORE issuing any deep snapshot IPC.
        // Prevents cold-launching apps from triggering testmanagerd's 60s target-session hang
        // or holding AsyncSerialGate.
        let readiness = TEAWDABridge.checkAccessibilityReadiness(forTargetBundleId: normalizedTarget)
        if !readiness.isReady {
            let reason = readiness.detail
                ?? "Target application accessibility service is not ready yet."
            throw HelperCommandError(
                code: .appNotReady,
                message: reason
            )
        }

        guard let activeBundleId = normalizedTarget ?? readiness.activeBundleId ?? resolveForegroundBundleId() else {
            throw HelperCommandError(
                code: .internalError,
                message: "Could not determine the foreground application; unable to capture foreground UI tree."
            )
        }

        let sbSnapshot: any XCUIElementSnapshot
        do {
            sbSnapshot = try TEAWDABridge.captureSpringBoardSnapshot(
                withTimeout: Self.springboardSnapshotTimeoutSec
            )
        } catch {
            throw Self.mapSnapshotError(
                error,
                bundleId: SnapshotPolicy.springboardBundleId,
                role: .springBoard,
                timeoutSec: Self.springboardSnapshotTimeoutSec
            )
        }
        let sbDeadline = Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec)

        var sbState = SnapshotEngine.ConversionState()
        let convertedSbNode = snapshotEngine.convertSnapshot(
            sbSnapshot,
            depth: 0,
            state: &sbState,
            deadline: sbDeadline,
            parentWindowContextID: nil
        )

        if let convertedSbNode, WindowPartitioner.containsLockScreenMarker(in: convertedSbNode) {
            lastObservedKeyboardVisible = false
            throw HelperCommandError(
                code: .deviceLocked,
                message: "Device is locked. Unlock the device before capturing UI hierarchy."
            )
        }

        let metrics = try readScreenMetrics(knownSpringboardSize: sbSnapshot.frame.size)
        let screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)

        var allWindows: [IosWindowSnapshot] = []
        var appKeyboards: [ExtractedNode] = []
        var sbKeyboards: [ExtractedNode] = []
        var alertWindows: [IosWindowSnapshot] = []
        var bannerWindows: [IosWindowSnapshot] = []
        var systemChromeWindows: [IosWindowSnapshot] = []
        var bannerTexts: [String] = []
        var appState = SnapshotEngine.ConversionState()

        if activeBundleId != SnapshotPolicy.springboardBundleId {
            if let sbNode = convertedSbNode {
                let sbPartition = WindowPartitioner.partitionSpringBoardNode(
                    sbNode,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
                sbKeyboards.append(contentsOf: sbPartition.keyboards)
                appendSpringBoardOverlays(
                    from: sbPartition,
                    includeSystemChrome: includeSystem,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    bannerWindows: &bannerWindows,
                    systemChromeWindows: &systemChromeWindows,
                    bannerTexts: &bannerTexts
                )
            }

            // Capture out-of-process system permission prompts (e.g. iOS 18 ContactsUI.LimitedAccessPromptView)
            // independently so they merge at layer=100 above the host app instead of being shadowed.
            let externalAlerts = try captureExternalSystemAlertWindows(
                excludingBundleId: activeBundleId,
                screenRectPt: screenRectPt
            )
            alertWindows.append(contentsOf: externalAlerts)

            let appSnap: any XCUIElementSnapshot
            do {
                appSnap = try TEAWDABridge.captureSnapshot(
                    forBundleId: activeBundleId,
                    timeout: Self.activeAppSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: activeBundleId,
                    role: .app,
                    timeoutSec: Self.activeAppSnapshotTimeoutSec
                )
            }
            let appDeadline = Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec)
            if let converted = snapshotEngine.convertSnapshot(
                appSnap,
                depth: 0,
                state: &appState,
                deadline: appDeadline,
                parentWindowContextID: nil
            ) {
                let (cleanedAppRoot, extractedAppKeyboards) = WindowPartitioner.extractKeyboards(
                    from: converted,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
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
            let homeNode: IosUiNode?
            if let convertedSbNode, sbState.truncation == nil {
                homeNode = convertedSbNode
            } else {
                sbState.truncation = nil
                let homeDeadline = Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec)
                homeNode = snapshotEngine.convertSnapshot(
                    sbSnapshot,
                    depth: 0,
                    state: &appState,
                    deadline: homeDeadline,
                    parentWindowContextID: nil
                )
            }

            let externalAlerts = try captureExternalSystemAlertWindows(
                excludingBundleId: activeBundleId,
                screenRectPt: screenRectPt
            )
            alertWindows.append(contentsOf: externalAlerts)

            if let sbNode = homeNode {
                let sbPartition = WindowPartitioner.partitionSpringBoardNode(
                    sbNode,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
                sbKeyboards.append(contentsOf: sbPartition.keyboards)
                appendSpringBoardOverlays(
                    from: sbPartition,
                    includeSystemChrome: false,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    bannerWindows: &bannerWindows,
                    systemChromeWindows: &systemChromeWindows,
                    bannerTexts: &bannerTexts
                )
                if let homeRoot = sbPartition.chromeRoot {
                    allWindows.append(
                        IosWindowSnapshot(
                            appId: SnapshotPolicy.springboardBundleId,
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

        let visibleKeyboards = WindowPartitioner.deduplicateKeyboards(appKeyboards + sbKeyboards)
        if !visibleKeyboards.isEmpty {
            let unionRect = WindowPartitioner.unionRectPt(visibleKeyboards.map(\.screenFramePt))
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

        let keyboardVisible = !visibleKeyboards.isEmpty
        lastObservedKeyboardVisible = keyboardVisible

        let truncation = appState.truncation ?? sbState.truncation
        return SnapshotContext(
            metrics: metrics,
            activeBundleId: activeBundleId,
            windows: allWindows,
            keyboardVisible: keyboardVisible,
            bannerTexts: bannerTexts,
            truncation: truncation
        )
    }

    // MARK: - Honest Foreground Resolution

    /// Resolves the active foreground bundle ID solely from `TEAWDABridge.activeAppsInfo()`
    /// (backed by WDA's `FBXCAXClientProxy.activeApplications` & `fb_appsInfoWithAxElements:`).
    /// Never scrapes SpringBoard `sceneID:` placeholders to fabricate foreground identity.
    func resolveForegroundBundleId() -> String? {
        let ownBundleIds = Set([
            Bundle.main.bundleIdentifier,
            "dev.tea.helper.host",
            "dev.tea.helper.uitests",
            "dev.tea.ioshelper.host",
            "dev.tea.ioshelper.uitests",
        ].compactMap { $0 })

        let externalAlertIds = Set(
            SnapshotPolicy.systemAlertBundleIds.filter { $0 != SnapshotPolicy.springboardBundleId }
        )

        var observedSpringboardForeground = false
        var observedExternalAlertId: String?

        for info in TEAWDABridge.activeAppsInfo() {
            let bundleId = info.bundleId
            if SnapshotPolicy.isIgnoredHelperBundleId(bundleId, ownBundleIds: ownBundleIds) {
                continue
            }
            if info.isSystemApplication || bundleId == SnapshotPolicy.springboardBundleId {
                if info.isForeground {
                    observedSpringboardForeground = true
                }
                continue
            }
            if externalAlertIds.contains(bundleId) {
                if info.isForeground {
                    observedExternalAlertId = bundleId
                }
                continue
            }
            if info.isForeground {
                return bundleId
            }
        }

        if let observedExternalAlertId {
            return observedExternalAlertId
        }

        return observedSpringboardForeground ? SnapshotPolicy.springboardBundleId : nil
    }

    // MARK: - Error Classification

    internal static func mapSnapshotError(
        _ error: Error,
        bundleId: String,
        role: SnapshotTargetRole,
        timeoutSec: TimeInterval? = nil
    ) -> HelperCommandError {
        let nsErr = error as NSError
        let descriptions = SnapshotPolicy.errorDescriptions(from: error)
        let kind = SnapshotPolicy.classifySnapshotError(
            descriptions: descriptions,
            domain: nsErr.domain,
            code: nsErr.code
        )
        let errorName = SnapshotPolicy.extractShortErrorName(from: error)
        let message = SnapshotPolicy.formatSnapshotErrorMessage(
            role: role,
            bundleId: bundleId,
            kind: kind,
            timeoutSec: timeoutSec,
            errorName: errorName
        )
        switch kind {
        case .appNotReady:
            return HelperCommandError(code: .appNotReady, message: message)
        case .timeout:
            return HelperCommandError(code: .timeout, message: message)
        case .internalError:
            return HelperCommandError(code: .internalError, message: message)
        }
    }

    // MARK: - Private Helpers

    private func captureExternalSystemAlertWindows(
        excludingBundleId activeBundleId: String,
        screenRectPt: IosRectPt
    ) throws -> [IosWindowSnapshot] {
        let foregroundActiveIds = Set(
            TEAWDABridge.activeAppsInfo()
                .filter { $0.isForeground }
                .map(\.bundleId)
        )

        var windows: [IosWindowSnapshot] = []
        for bundleId in SnapshotPolicy.systemAlertBundleIds {
            guard bundleId != SnapshotPolicy.springboardBundleId,
                  bundleId != activeBundleId,
                  foregroundActiveIds.contains(bundleId)
            else {
                continue
            }
            let alertSnap: any XCUIElementSnapshot
            do {
                alertSnap = try TEAWDABridge.captureSnapshot(
                    forBundleId: bundleId,
                    timeout: Self.springboardSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: bundleId,
                    role: .externalSystemAlert,
                    timeoutSec: Self.springboardSnapshotTimeoutSec
                )
            }
            var alertState = SnapshotEngine.ConversionState()
            let deadline = Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec)
            guard let alertRoot = snapshotEngine.convertSnapshot(
                alertSnap,
                depth: 0,
                state: &alertState,
                deadline: deadline,
                parentWindowContextID: nil
            ) else {
                continue
            }
            guard !alertRoot.frame.isEmpty || !alertRoot.children.isEmpty else {
                continue
            }
            let bounds = !alertRoot.frame.isEmpty ? alertRoot.frame : screenRectPt
            windows.append(
                IosWindowSnapshot(
                    appId: bundleId,
                    type: .system,
                    layer: 100,
                    boundsPt: bounds,
                    focused: true,
                    root: alertRoot
                )
            )
        }
        return windows
    }

    private func appendSpringBoardOverlays(
        from partition: SpringBoardPartition,
        includeSystemChrome: Bool,
        screenRectPt: IosRectPt,
        alertWindows: inout [IosWindowSnapshot],
        bannerWindows: inout [IosWindowSnapshot],
        systemChromeWindows: inout [IosWindowSnapshot],
        bannerTexts: inout [String]
    ) {
        for overlay in partition.blockingOverlays {
            alertWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 100,
                    boundsPt: overlay.screenFramePt.isEmpty ? nil : overlay.screenFramePt,
                    focused: true,
                    root: overlay.node
                )
            )
        }
        for banner in partition.banners {
            let text = WindowPartitioner.extractReadableText(from: banner.node)
            if !text.isEmpty {
                bannerTexts.append(text)
            }
            bannerWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 90,
                    boundsPt: banner.screenFramePt.isEmpty ? nil : banner.screenFramePt,
                    focused: true,
                    root: banner.node
                )
            )
        }
        if includeSystemChrome, let chromeRoot = partition.chromeRoot {
            systemChromeWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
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
