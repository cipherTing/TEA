import CoreGraphics
import Foundation
import ObjectiveC.runtime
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
    let bannerTexts: [String]
    let locked: Bool
}

/// Observes display metrics, honest foreground application identity, multi-process system alert
/// overlays (including iOS 18+ `ContactsUI.LimitedAccessPromptView`), and runtime lock-screen state.
@MainActor
internal final class AppAndAlertObserver {
    private let springboard = XCUIApplication(bundleIdentifier: SnapshotPolicy.springboardBundleId)
    private let snapshotEngine: SnapshotEngine
    private var cachedDisplayBaseline: DisplayBaseline?

    init(snapshotEngine: SnapshotEngine) {
        self.snapshotEngine = snapshotEngine
    }

    // MARK: - Lock-Screen Guard

    /// Throws `.deviceLocked` if protected data is unavailable (O(1) in-process check for hot action paths).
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

    /// O(1) lock-screen check suitable for `/state` and coordinate/key actions without scanning SpringBoard's tree.
    func isDeviceLockedLight() -> Bool {
        !UIApplication.shared.isProtectedDataAvailable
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
            let sbFrame = springboard.frame
            if isFiniteRect(sbFrame) && sbFrame.width > 1 && sbFrame.height > 1 {
                liveSbSizePt = IosSizePt(width: Double(sbFrame.width), height: Double(sbFrame.height))
            } else {
                liveSbSizePt = nil
            }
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
        let screenBounds = mainScreen.bounds.size
        let screenBoundsPt: IosSizePt? =
            (screenBounds.width.isFinite && screenBounds.width > 1 && screenBounds.height.isFinite && screenBounds.height > 1)
                ? IosSizePt(width: Double(screenBounds.width), height: Double(screenBounds.height))
                : nil
        let screenScale = Double(mainScreen.scale)

        let resolved = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: liveSbSizePt,
            cachedBaseline: cachedDisplayBaseline,
            nativeBoundsPx: nativeBoundsPx,
            nativeScale: nativeScale,
            screenBoundsPt: screenBoundsPt,
            screenScale: screenScale,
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
            return LightStateObservation(
                activeBundleId: nil,
                keyboardVisible: false,
                bannerTexts: [],
                locked: true
            )
        }

        if includeBanners {
            let sbDeadline = Date().addingTimeInterval(0.4)
            let sbSnapshot = try? springboard.snapshot()
            var sbState = SnapshotEngine.ConversionState()
            let convertedSbNode: IosUiNode? = sbSnapshot.flatMap { snap in
                snapshotEngine.convertSnapshot(
                    snap,
                    depth: 0,
                    state: &sbState,
                    deadline: sbDeadline,
                    inheritedOffset: .zero,
                    parentWindowContextID: nil
                )
            }
            if let convertedSbNode, WindowPartitioner.containsLockScreenMarker(in: convertedSbNode) {
                return LightStateObservation(
                    activeBundleId: nil,
                    keyboardVisible: false,
                    bannerTexts: [],
                    locked: true
                )
            }
            let metrics = try readScreenMetrics(knownSpringboardSize: sbSnapshot?.frame.size)
            let activeBundleId = resolveForegroundBundleId(springboardSnapshot: sbSnapshot)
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
            let keyboardVisible = sbHasKeyboard || hasVisibleAppKeyboard(activeBundleId: activeBundleId)
            return LightStateObservation(
                activeBundleId: activeBundleId,
                keyboardVisible: keyboardVisible,
                bannerTexts: bannerTexts,
                locked: false
            )
        }

        let activeBundleId = resolveForegroundBundleId(springboardSnapshot: nil)
        let keyboardVisible = hasVisibleKeyboard(activeBundleId: activeBundleId)
        return LightStateObservation(
            activeBundleId: activeBundleId,
            keyboardVisible: keyboardVisible,
            bannerTexts: [],
            locked: false
        )
    }

    // MARK: - Full Snapshot Capture & Multi-Process Window Merging

    func captureSnapshotContext(includeSystem: Bool) async throws -> SnapshotContext {
        if !UIApplication.shared.isProtectedDataAvailable {
            throw HelperCommandError(
                code: .deviceLocked,
                message: "Device is locked. Unlock the device before capturing UI hierarchy."
            )
        }

        let sbDeadline = Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec)
        let sbSnapshot = try? springboard.snapshot()

        var sbState = SnapshotEngine.ConversionState()
        let convertedSbNode: IosUiNode?
        if let sbSnapshot {
            convertedSbNode = snapshotEngine.convertSnapshot(
                sbSnapshot,
                depth: 0,
                state: &sbState,
                deadline: sbDeadline,
                inheritedOffset: .zero,
                parentWindowContextID: nil
            )
        } else {
            convertedSbNode = nil
        }

        if let convertedSbNode, WindowPartitioner.containsLockScreenMarker(in: convertedSbNode) {
            throw HelperCommandError(
                code: .deviceLocked,
                message: "Device is locked. Unlock the device before capturing UI hierarchy."
            )
        }

        let metrics = try readScreenMetrics(knownSpringboardSize: sbSnapshot?.frame.size)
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
            let externalAlerts = captureExternalSystemAlertWindows(
                excludingBundleId: activeBundleId,
                screenRectPt: screenRectPt
            )
            alertWindows.append(contentsOf: externalAlerts)

            // Fast accessibilityDeadline responsiveness probe before snapshotting foreground app.
            let activeApp = XCUIApplication(bundleIdentifier: activeBundleId)
            try await snapshotEngine.probeAccessibilityResponsiveness(
                of: activeApp,
                bundleId: activeBundleId
            )

            let appDeadline = Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec)
            let appSnap: any XCUIElementSnapshot
            do {
                appSnap = try activeApp.snapshot()
            } catch {
                throw HelperCommandError(
                    code: .internalError,
                    message: "Failed to capture UI hierarchy for \(activeBundleId): \(error.localizedDescription)"
                )
            }
            if let converted = snapshotEngine.convertSnapshot(
                appSnap,
                depth: 0,
                state: &appState,
                deadline: appDeadline,
                inheritedOffset: .zero,
                parentWindowContextID: nil
            ) {
                let (cleanedAppRoot, extractedAppKeyboards) = WindowPartitioner.extractKeyboards(from: converted)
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
            guard let sbSnapshot else {
                throw HelperCommandError(
                    code: .internalError,
                    message: "Failed to capture UI hierarchy for \(SnapshotPolicy.springboardBundleId)."
                )
            }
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
                    inheritedOffset: .zero,
                    parentWindowContextID: nil
                )
            }

            let externalAlerts = captureExternalSystemAlertWindows(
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

    // MARK: - Honest Foreground Resolution

    func resolveForegroundBundleId(
        springboardSnapshot: (any XCUIElementSnapshot)?
    ) -> String? {
        let ownBundleIds = Set([
            Bundle.main.bundleIdentifier,
            "dev.tea.ioshelper.host",
            "dev.tea.ioshelper.uitests",
        ].compactMap { $0 })

        let externalAlertIds = Set(
            SnapshotPolicy.systemAlertBundleIds.filter { $0 != SnapshotPolicy.springboardBundleId }
        )

        var observedSpringboardForeground = false
        var observedExternalAlertId: String?

        // 1. Primary: runtime XCAXClient_iOS active applications filtered to .runningForeground.
        for bundleId in probeActiveBundleIdsViaRuntime() {
            if SnapshotPolicy.isIgnoredHelperBundleId(bundleId, ownBundleIds: ownBundleIds) {
                continue
            }
            if bundleId == SnapshotPolicy.springboardBundleId {
                if springboard.state == .runningForeground {
                    observedSpringboardForeground = true
                }
                continue
            }
            if externalAlertIds.contains(bundleId) {
                if XCUIApplication(bundleIdentifier: bundleId).state == .runningForeground {
                    observedExternalAlertId = bundleId
                }
                continue
            }
            if XCUIApplication(bundleIdentifier: bundleId).state == .runningForeground {
                return bundleId
            }
        }

        // 2. SpringBoard snapshot sceneID:<bundleId>-... or embedded .application nodes.
        if let sb = springboardSnapshot {
            var candidates: [String] = []
            collectCandidateBundleIds(from: sb, depth: 0, into: &candidates)
            for rawCandidate in candidates {
                if SnapshotPolicy.isIgnoredHelperBundleId(rawCandidate, ownBundleIds: ownBundleIds) ||
                    rawCandidate == SnapshotPolicy.springboardBundleId ||
                    externalAlertIds.contains(rawCandidate)
                {
                    continue
                }
                if XCUIApplication(bundleIdentifier: rawCandidate).state == .runningForeground {
                    return rawCandidate
                }
            }
        }

        // 3. Out-of-process system alert prompt when no underlying app reported foreground.
        if let observedExternalAlertId {
            return observedExternalAlertId
        }
        for alertBundleId in SnapshotPolicy.systemAlertBundleIds where alertBundleId != SnapshotPolicy.springboardBundleId {
            if XCUIApplication(bundleIdentifier: alertBundleId).state == .runningForeground {
                return alertBundleId
            }
        }

        // 4. Return SpringBoard ONLY when the OS probe genuinely reported it as foreground; never fabricate.
        return observedSpringboardForeground ? SnapshotPolicy.springboardBundleId : nil
    }

    // MARK: - Private Helpers

    private func captureExternalSystemAlertWindows(
        excludingBundleId activeBundleId: String,
        screenRectPt: IosRectPt
    ) -> [IosWindowSnapshot] {
        var windows: [IosWindowSnapshot] = []
        for bundleId in SnapshotPolicy.systemAlertBundleIds {
            guard bundleId != SnapshotPolicy.springboardBundleId,
                  bundleId != activeBundleId
            else {
                continue
            }
            let alertApp = XCUIApplication(bundleIdentifier: bundleId)
            guard alertApp.state == .runningForeground,
                  let alertSnap = try? alertApp.snapshot()
            else {
                continue
            }
            var alertState = SnapshotEngine.ConversionState()
            let deadline = Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec)
            guard let alertRoot = snapshotEngine.convertSnapshot(
                alertSnap,
                depth: 0,
                state: &alertState,
                deadline: deadline,
                inheritedOffset: .zero,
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
        for candidate in SnapshotPolicy.extractSceneBundleIds(from: id) where !out.contains(candidate) {
            out.append(candidate)
        }
        for child in snapshot.children {
            collectCandidateBundleIds(from: child, depth: depth + 1, into: &out)
        }
    }

    private func hasVisibleAppKeyboard(activeBundleId: String?) -> Bool {
        guard let activeBundleId, activeBundleId != SnapshotPolicy.springboardBundleId else {
            return false
        }
        let activeKb = XCUIApplication(bundleIdentifier: activeBundleId).keyboards.firstMatch
        guard activeKb.exists else { return false }
        let frame = activeKb.frame
        return isFiniteRect(frame) && frame.size.width > 0 && frame.size.height > 0
    }

    private func hasVisibleKeyboard(activeBundleId: String?) -> Bool {
        if hasVisibleAppKeyboard(activeBundleId: activeBundleId) {
            return true
        }
        let sbKb = springboard.keyboards.firstMatch
        guard sbKb.exists else { return false }
        let frame = sbKb.frame
        return isFiniteRect(frame) && frame.size.width > 0 && frame.size.height > 0
    }
}
