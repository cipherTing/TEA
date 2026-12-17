import Foundation

public struct ExtractedNode: Equatable, Sendable {
    public let node: IosUiNode
    public let screenFramePt: IosRectPt

    public init(node: IosUiNode, screenFramePt: IosRectPt) {
        self.node = node
        self.screenFramePt = screenFramePt
    }
}

/// Partitioned SpringBoard hierarchy separating blocking alerts/sheets/dialogs from system chrome.
public struct SpringBoardPartition: Equatable, Sendable {
    public let blockingOverlays: [ExtractedNode]
    public let chromeRoot: IosUiNode?

    public init(blockingOverlays: [ExtractedNode], chromeRoot: IosUiNode?) {
        self.blockingOverlays = blockingOverlays
        self.chromeRoot = chromeRoot
    }
}

/// Pure-Swift SpringBoard alert partitioning, native multi-`UIWindow` Z-order splitting
/// (preserving every non-empty `layer=N` without hiding lower windows), and keyboard inspection.
public enum WindowPartitioner {
    private static let structuralShellTypes: Set<String> = ["Application", "Window", "Other", "Group"]

    /// Partitions a SpringBoard tree into blocking overlays (`Alert`/`Sheet`/`Dialog`) and remaining chrome.
    public static func partitionSpringBoardNode(_ root: IosUiNode) -> SpringBoardPartition {
        var overlays: [ExtractedNode] = []

        func walk(_ node: IosUiNode) -> IosUiNode? {
            if ["Alert", "Sheet", "Dialog"].contains(node.elementType) && !node.frame.isEmpty {
                overlays.append(ExtractedNode(node: node, screenFramePt: node.frame))
                return nil
            }
            var copy = node
            copy.children = node.children.compactMap(walk)
            if node.elementType == "Window" && copy.children.isEmpty && !node.children.isEmpty {
                return nil
            }
            return copy
        }

        let chromeRoot = walk(root)
        return SpringBoardPartition(blockingOverlays: overlays, chromeRoot: chromeRoot)
    }

    /// Computes the deterministic base window identifier (`w<windowContextID>`, or a layer-keyed
    /// `w0_<type>_<layer>` fallback when `windowContextID` is absent or zero).
    public static func baseWindowId(
        windowContextID: Int64?,
        type: IosWindowType,
        layer: Int
    ) -> String {
        if let ctx = windowContextID, ctx > 0 {
            return "w\(ctx)"
        }
        return "w0_\(type.rawValue)_\(layer)"
    }

    /// Assigns deterministic, tree-unique `w...` identifiers to `windows` in ascending
    /// `(layer, originalIndex)` order so lower windows keep stable IDs even if an upper window
    /// collides on the same `windowContextID`.
    public static func assignStableWindowIds(_ windows: [IosWindowSnapshot]) -> [IosWindowSnapshot] {
        guard !windows.isEmpty else { return [] }
        let orderedIndices = windows.indices.sorted { lhs, rhs in
            if windows[lhs].layer != windows[rhs].layer {
                return windows[lhs].layer < windows[rhs].layer
            }
            return lhs < rhs
        }
        var result = windows
        var usedIds: Set<String> = []
        usedIds.reserveCapacity(windows.count)

        for idx in orderedIndices {
            let win = windows[idx]
            let rawBase = CompactTreeFormatter.nonBlank(win.id)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                ?? baseWindowId(windowContextID: win.windowContextID, type: win.type, layer: win.layer)
            let base = rawBase.hasPrefix("w") ? rawBase : "w\(rawBase)"
            var candidate = base
            if !usedIds.insert(candidate).inserted {
                var suffix = 2
                while true {
                    candidate = "\(base)_\(suffix)"
                    if usedIds.insert(candidate).inserted { break }
                    suffix += 1
                }
            }
            result[idx].id = candidate
        }
        return result
    }

    /// Applies an optional `windows` ID filter to `windows`, assigning stable IDs first.
    /// Focused blocking system windows (`type == .system && focused`) ALWAYS remain expanded.
    public static func applyWindowFilter(
        _ windows: [IosWindowSnapshot],
        filter: Set<String>?
    ) -> [IosWindowSnapshot] {
        var assigned = assignStableWindowIds(windows)
        guard let filter else { return assigned }
        for idx in assigned.indices {
            if assigned[idx].type == .system && assigned[idx].focused {
                assigned[idx].isFiltered = false
            } else if let id = assigned[idx].id, filter.contains(id) {
                assigned[idx].isFiltered = false
            } else {
                assigned[idx].isFiltered = true
            }
        }
        return assigned
    }

    /// Splits an application snapshot into Z-ordered `IosWindowSnapshot`s (assigning native Z-order
    /// `layer = 1 + rawIdx` to Apple AX's back-to-front `Window` children so `CompactTreeFormatter`
    /// renders top-to-bottom with identical layer deltas in full and filtered modes).
    /// Both single-window and multi-window trees use `Window` as the direct root child without an
    /// extra `Application` wrapper. Only prunes truly empty / off-screen HUD or hardware-keyboard shells.
    public static func splitApplicationWindows(
        from appRoot: IosUiNode,
        appId: String,
        ownerPid: Int32? = nil,
        screenRectPt: IosRectPt,
        hasBlockingAlert: Bool = false
    ) -> [IosWindowSnapshot] {
        let viewport = screenRectPt.isEmpty ? nil : screenRectPt
        let effectiveRootPid = appRoot.ownerPid ?? ownerPid

        let allChildrenAreWindows = !appRoot.children.isEmpty &&
            appRoot.children.allSatisfy { $0.elementType == "Window" }

        guard allChildrenAreWindows else {
            return assignStableWindowIds([
                IosWindowSnapshot(
                    appId: appId,
                    type: .app,
                    layer: 1,
                    boundsPt: screenRectPt,
                    focused: !hasBlockingAlert,
                    ownerPid: effectiveRootPid,
                    windowContextID: appRoot.windowContextID,
                    root: appRoot
                ),
            ])
        }

        let indexedNonEmpty = appRoot.children.enumerated().filter { _, win in
            hasVisibleOnScreenContent(in: win, viewport: viewport)
        }
        if indexedNonEmpty.isEmpty {
            return assignStableWindowIds([
                IosWindowSnapshot(
                    appId: appId,
                    type: .app,
                    layer: 1,
                    boundsPt: screenRectPt,
                    focused: !hasBlockingAlert,
                    ownerPid: effectiveRootPid,
                    windowContextID: appRoot.windowContextID,
                    root: appRoot
                ),
            ])
        }

        let isSingleWindow = indexedNonEmpty.count == 1
        let snapshots = indexedNonEmpty.map { rawIdx, win in
            let bounds = !win.frame.isEmpty ? win.frame : screenRectPt
            let isFocused = isSingleWindow
                ? !hasBlockingAlert
                : (!hasBlockingAlert && win.isMainWindow)
            return IosWindowSnapshot(
                appId: appId,
                type: .app,
                layer: 1 + rawIdx,
                boundsPt: bounds,
                focused: isFocused,
                ownerPid: win.ownerPid ?? effectiveRootPid,
                windowContextID: win.windowContextID ?? appRoot.windowContextID,
                root: win
            )
        }
        return assignStableWindowIds(snapshots)
    }

    /// Checks whether a shallow (`maxDepth=2`) `Window` snapshot node represents a live on-screen window.
    /// Unlike full-depth `hasVisibleOnScreenContent`, depth-2 structural wrappers (`Other`/`Group`) have
    /// truncated children and therefore count as live whenever their frame intersects the viewport.
    public static func hasShallowVisibleContent(
        in windowNode: IosUiNode,
        viewport: IosRectPt?
    ) -> Bool {
        guard windowNode.isVisible, !windowNode.children.isEmpty else { return false }
        guard let viewport else {
            return windowNode.children.contains { child in
                child.isVisible && (!child.frame.isEmpty || hasSemanticContent(child) || !child.children.isEmpty)
            }
        }
        for child in windowNode.children where child.isVisible {
            let clipped = clipRectPt(child.frame, to: viewport)
            if child.elementType == "Keyboard" {
                if !child.children.isEmpty {
                    if hasVisibleOnScreenContent(in: child, viewport: viewport) { return true }
                    continue
                }
                if let clipped,
                   !(clipped.width >= viewport.width * 0.85 && clipped.height >= viewport.height * 0.85)
                {
                    return true
                }
                continue
            }
            if clipped != nil {
                return true
            }
            if child.frame.isEmpty && !child.children.isEmpty {
                if hasVisibleOnScreenContent(in: child, viewport: viewport) { return true }
            }
        }
        return false
    }

    /// Detects whether an on-screen software keyboard is visible across non-filtered `windows`
    /// (mirrors WDA `FBKeyboard.m:29-42`).
    public static func hasVisibleKeyboard(
        in windows: [IosWindowSnapshot],
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0
    ) -> Bool {
        let viewport = makeViewportRect(screenWidthPt: screenWidthPt, screenHeightPt: screenHeightPt)
        return windows.contains { !$0.isFiltered && hasVisibleKeyboard(in: $0.root, viewport: viewport) }
    }

    public static func hasMeaningfulContent(in root: IosUiNode) -> Bool {
        func walk(_ node: IosUiNode) -> Bool {
            guard node.isVisible else { return false }
            if !structuralShellTypes.contains(node.elementType) { return true }
            if node.elementType != "Application" && hasSemanticContent(node) { return true }
            return node.children.contains(where: walk)
        }
        return walk(root)
    }

    public static func extractReadableText(from node: IosUiNode) -> String {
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
            for child in current.children { collect(child) }
        }
        collect(node)
        return parts.joined(separator: " ")
    }

    // MARK: - Private Helpers

    private static func hasVisibleKeyboard(in node: IosUiNode, viewport: IosRectPt?) -> Bool {
        guard node.isVisible else { return false }
        if node.elementType == "Keyboard" {
            return hasVisibleOnScreenKey(in: node, viewport: viewport)
        }
        return node.children.contains { hasVisibleKeyboard(in: $0, viewport: viewport) }
    }

    private static func hasVisibleOnScreenKey(in keyboardNode: IosUiNode, viewport: IosRectPt?) -> Bool {
        func walk(_ node: IosUiNode) -> Bool {
            for child in node.children where child.isVisible {
                if child.elementType == "Key" || child.elementType == "Button" {
                    let hasCaption = CompactTreeFormatter.nonBlank(child.label) != nil ||
                        CompactTreeFormatter.nonBlank(child.title) != nil
                    if hasCaption, clipRectPt(child.frame, to: viewport) != nil {
                        return true
                    }
                }
                if walk(child) { return true }
            }
            return false
        }
        return walk(keyboardNode)
    }

    private static func hasVisibleOnScreenContent(in windowNode: IosUiNode, viewport: IosRectPt?) -> Bool {
        guard windowNode.isVisible else { return false }
        guard let viewport else { return hasMeaningfulContent(in: windowNode) }

        func walk(_ node: IosUiNode, isRootWindow: Bool) -> Bool {
            guard node.isVisible else { return false }
            let clipped = clipRectPt(node.frame, to: viewport)
            if !isRootWindow {
                if node.elementType == "Keyboard" {
                    if !node.children.isEmpty {
                        return node.children.contains { walk($0, isRootWindow: false) }
                    }
                    if let clipped,
                       !(clipped.width >= viewport.width * 0.85 && clipped.height >= viewport.height * 0.85)
                    {
                        return true
                    }
                    return false
                }
                if clipped != nil && (!structuralShellTypes.contains(node.elementType) || hasSemanticContent(node)) {
                    return true
                }
            }
            return node.children.contains { walk($0, isRootWindow: false) }
        }

        return walk(windowNode, isRootWindow: true)
    }

    private static func makeViewportRect(screenWidthPt: Double, screenHeightPt: Double) -> IosRectPt? {
        guard screenWidthPt.isFinite, screenWidthPt > 0, screenHeightPt.isFinite, screenHeightPt > 0 else {
            return nil
        }
        return IosRectPt(x: 0, y: 0, width: screenWidthPt, height: screenHeightPt)
    }

    private static func clipRectPt(_ rect: IosRectPt, to viewport: IosRectPt?) -> IosRectPt? {
        guard !rect.isEmpty else { return nil }
        guard let viewport else { return rect }
        let left = max(rect.x, viewport.x)
        let top = max(rect.y, viewport.y)
        let right = min(rect.x + rect.width, viewport.x + viewport.width)
        let bottom = min(rect.y + rect.height, viewport.y + viewport.height)
        guard right > left, bottom > top else { return nil }
        return IosRectPt(x: left, y: top, width: right - left, height: bottom - top)
    }

    private static func hasSemanticContent(_ node: IosUiNode) -> Bool {
        [node.label, node.title, node.value, node.identifier].contains { CompactTreeFormatter.nonBlank($0) != nil }
    }
}
