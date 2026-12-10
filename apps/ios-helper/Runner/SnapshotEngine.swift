import CoreGraphics
import Foundation
import ObjectiveC.runtime
import TeaIosCore
import XCTest

internal func isFiniteRect(_ rect: CGRect) -> Bool {
    !rect.isNull && !rect.isInfinite &&
        rect.origin.x.isFinite && rect.origin.y.isFinite &&
        rect.size.width.isFinite && rect.size.height.isFinite
}

/// Captures and converts `XCUIElementSnapshot` trees with bounded IPC parameters,
/// pre-snapshot responsiveness probing (`accessibilityDeadline`), and Maestro 3-signal cross-process offsets.
@MainActor
internal final class SnapshotEngine {
    internal struct ConversionState {
        var nodeCount: Int = 0
        var truncation: TreeTruncationInfo? = nil

        mutating func recordTruncation(reason: String) {
            if truncation == nil {
                truncation = TreeTruncationInfo(reason: reason, nodeCount: nodeCount)
            }
        }
    }

    private static let swizzleLock = NSLock()
    private static var didInstallDefaultParametersSwizzle = false

    init() {
        Self.installBoundedDefaultParametersOnce()
    }

    /// Swizzles `-[XCAXClient_iOS defaultParameters]` once per process so `testmanagerd` enforces
    /// `maxDepth=50`, `maxChildren=2000`, `maxArrayCount=2000` over Apple's native defaults without
    /// losing Apple's native attribute set (`visibleFrame`, `windowContextID`, `isRemote`, `hasFocus`).
    static func installBoundedDefaultParametersOnce() {
        swizzleLock.lock()
        defer { swizzleLock.unlock() }
        guard !didInstallDefaultParametersSwizzle else { return }

        guard let axClientClass = NSClassFromString("XCAXClient_iOS") else {
            return
        }
        let selector = NSSelectorFromString("defaultParameters")
        guard let method = class_getInstanceMethod(axClientClass, selector) else {
            return
        }

        let originalImp = method_getImplementation(method)
        typealias OriginalDefaultParametersFn = @convention(c) (AnyObject, Selector) -> Unmanaged<NSDictionary>?

        let replacementBlock: @convention(block) (AnyObject) -> NSDictionary = { receiver in
            let originalFn = unsafeBitCast(originalImp, to: OriginalDefaultParametersFn.self)
            var merged = (originalFn(receiver, selector)?.takeUnretainedValue() as? [AnyHashable: Any]) ?? [:]
            for (key, value) in SnapshotPolicy.buildSnapshotParameters() {
                merged[key] = value
            }
            return merged as NSDictionary
        }

        let newImp = imp_implementationWithBlock(replacementBlock)
        method_setImplementation(method, newImp)
        didInstallDefaultParametersSwizzle = true
    }

    /// Fast pre-snapshot single-attribute responsiveness probe constrained by `accessibilityDeadlineSec`.
    /// Fails promptly with a structured error if the target app's main thread / accessibility server is hung.
    func probeAccessibilityResponsiveness(
        of app: XCUIApplication,
        bundleId: String,
        deadlineSec: TimeInterval = SnapshotPolicy.accessibilityDeadlineSec
    ) async throws {
        // Touch state once so XCUIApplication resolves its current process / accessibilityElement.
        _ = app.state

        let axElementSel = NSSelectorFromString("accessibilityElement")
        let appObj = app as NSObject
        guard appObj.responds(to: axElementSel),
              let axElement = appObj.perform(axElementSel)?.takeUnretainedValue() as? NSObject
        else {
            return
        }

        guard let remoteInterface = resolveRemoteAccessibilityInterface() else {
            return
        }
        let fetchSel = NSSelectorFromString("fetchAttributes:forElement:reply:")
        guard let fetchMethod = class_getInstanceMethod(type(of: remoteInterface), fetchSel) else {
            return
        }

        typealias FetchAttributesFn = @convention(c) (
            NSObject,
            Selector,
            NSArray,
            NSObject,
            @escaping @convention(block) (NSDictionary?, NSError?) -> Void
        ) -> Void
        let fetchImp = unsafeBitCast(method_getImplementation(fetchMethod), to: FetchAttributesFn.self)

        let probeAttrs: NSArray = ["XC_kAXXCAttributeFrame"] as NSArray
        let safeDeadline = max(0.2, deadlineSec)

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let lock = NSLock()
            var finished = false

            let timeoutWork = DispatchWorkItem {
                lock.lock()
                let shouldResume = !finished
                finished = true
                lock.unlock()
                guard shouldResume else { return }
                continuation.resume(
                    throwing: HelperCommandError(
                        code: .internalError,
                        message: "Accessibility responsiveness probe timed out after \(safeDeadline)s for \(bundleId)."
                    )
                )
            }

            DispatchQueue.global(qos: .userInitiated).asyncAfter(
                deadline: .now() + safeDeadline,
                execute: timeoutWork
            )

            fetchImp(remoteInterface, fetchSel, probeAttrs, axElement) { attrs, error in
                lock.lock()
                let shouldResume = !finished
                finished = true
                lock.unlock()
                timeoutWork.cancel()
                guard shouldResume else { return }
                if let error, attrs == nil {
                    continuation.resume(
                        throwing: HelperCommandError(
                            code: .internalError,
                            message: "Accessibility responsiveness probe failed for \(bundleId): \(error.localizedDescription)"
                        )
                    )
                } else {
                    continuation.resume()
                }
            }
        }
    }

    func convertSnapshot(
        _ snapshot: any XCUIElementSnapshot,
        depth: Int,
        state: inout ConversionState,
        deadline: Date,
        inheritedOffset: IosPointPt,
        parentWindowContextID: Double?
    ) -> IosUiNode? {
        if depth > SnapshotPolicy.maxTreeDepth {
            state.recordTruncation(reason: "depth")
            return nil
        }
        if state.nodeCount >= SnapshotPolicy.maxTreeNodes {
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

        let typeName = Self.elementTypeName(snapshot.elementType)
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
        if depth < SnapshotPolicy.maxTreeDepth {
            children.reserveCapacity(rawChildren.count)
            for child in rawChildren {
                if state.nodeCount >= SnapshotPolicy.maxTreeNodes {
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
        let isVisible = frameFinite && (hasArea || children.contains(where: \.isVisible))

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

    // MARK: - Private Helpers

    private func resolveRemoteAccessibilityInterface() -> NSObject? {
        let sharedDevice = XCUIDevice.shared as NSObject
        let axInterfaceSel = NSSelectorFromString("accessibilityInterface")
        let remoteInterfaceSel = NSSelectorFromString("remoteAccessibilityInterface")
        if sharedDevice.responds(to: axInterfaceSel),
           let axClient = sharedDevice.perform(axInterfaceSel)?.takeUnretainedValue() as? NSObject,
           axClient.responds(to: remoteInterfaceSel),
           let remote = axClient.perform(remoteInterfaceSel)?.takeUnretainedValue() as? NSObject
        {
            return remote
        }

        let sharedSessionSel = NSSelectorFromString("sharedSession")
        if let sessionClass = NSClassFromString("XCTRunnerDaemonSession") as? NSObject.Type,
           let method = class_getClassMethod(sessionClass, sharedSessionSel)
        {
            typealias SharedSessionFn = @convention(c) (AnyClass, Selector) -> Unmanaged<NSObject>?
            let imp = unsafeBitCast(method_getImplementation(method), to: SharedSessionFn.self)
            return imp(sessionClass, sharedSessionSel)?.takeUnretainedValue()
        }
        return nil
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
