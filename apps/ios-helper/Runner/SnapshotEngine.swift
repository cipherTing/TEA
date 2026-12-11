import CoreGraphics
import Foundation
import TeaIosCore
import XCTest

internal func isFiniteRect(_ rect: CGRect) -> Bool {
    !rect.isNull && !rect.isInfinite &&
        rect.origin.x.isFinite && rect.origin.y.isFinite &&
        rect.size.width.isFinite && rect.size.height.isFinite
}

/// Converts `XCUIElementSnapshot` trees returned by `TEAWDABridge` (`WebDriverAgentLib`)
/// into `TeaIosCore.IosUiNode` with Maestro 3-signal cross-process offsets.
/// IPC snapshot parameter bounds (`maxDepth`, `maxChildren`, `maxArrayCount`) are managed
/// solely by `WebDriverAgentLib` via `TEAWDABridge.configure(...)`.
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

    init() {}

    func convertSnapshot(
        _ snapshot: any XCUIElementSnapshot,
        depth: Int,
        state: inout ConversionState,
        deadline: Date,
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
            hasFocus: snapshotHasKeyboardFocus(snapshot),
            isVisible: isVisible,
            crossProcessWindowOffset: localOffset,
            children: children
        )
    }

    // MARK: - Private Helpers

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

    private func snapshotHasKeyboardFocus(_ snapshot: any XCUIElementSnapshot) -> Bool {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString("hasKeyboardFocus"))
        else {
            return false
        }
        return (obj.value(forKey: "hasKeyboardFocus") as? NSNumber)?.boolValue ?? false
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
