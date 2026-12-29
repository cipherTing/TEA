import Foundation

/// Identity key for identical-bounds ghost nodes strictly within a single window (`windowIndex`).
/// Never deduplicates across distinct window layers.
internal struct GhostNodeKey: Hashable, Sendable {
    private static let nonDeduplicatableTypes: Set<String> = ["Application", "Window"]

    let windowIndex: Int
    let normalizedType: String
    let text: String
    let label: String
    let identifier: String
    let value: String
    let left: Int
    let top: Int
    let right: Int
    let bottom: Int

    static func make(
        windowIndex: Int,
        normalizedType: String,
        text: String?,
        label: String?,
        identifier: String?,
        value: String?,
        bounds: PixelBounds
    ) -> GhostNodeKey? {
        guard !bounds.isEmpty, !nonDeduplicatableTypes.contains(normalizedType) else { return nil }
        let normText = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normId = identifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normValue = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !normText.isEmpty || !normLabel.isEmpty || !normId.isEmpty || !normValue.isEmpty else {
            return nil
        }
        return GhostNodeKey(
            windowIndex: windowIndex,
            normalizedType: normalizedType,
            text: normText,
            label: normLabel,
            identifier: normId,
            value: normValue,
            left: bounds.left,
            top: bounds.top,
            right: bounds.right,
            bottom: bounds.bottom
        )
    }
}

/// Normalized semantic attributes derived once per `IosUiNode`.
internal struct SemanticNodeFields {
    let normalizedType: String
    let text: String?
    let label: String?
    let normalizedIdentifier: String?
    let hint: String?
    let value: String?
    let checked: Bool
    let password: Bool
}

internal struct ResolvedTreeNode {
    let raw: IosUiNode
    let fields: SemanticNodeFields
    let effectiveAppId: String?
    let effectiveVisible: Bool
    let rawBoundsPx: PixelBounds
    let boundsPx: PixelBounds
    let clipped: Bool
    let clippedEdges: [String]
    let offscreen: Bool
    let offscreenDirection: String?
    let inheritedOffscreen: Bool
    let path: [Int]
    let children: [ResolvedTreeNode]

    var isSelfVisibleOnScreen: Bool {
        effectiveVisible && !boundsPx.isEmpty && !offscreen
    }

    var hasAnyVisibleBounds: Bool {
        isSelfVisibleOnScreen || (effectiveVisible && children.contains(where: \.hasAnyVisibleBounds))
    }
}

public struct FormattedTreeResult: Equatable, Sendable {
    public let tree: String
    public let refs: [String: RefEntry]

    public init(tree: String, refs: [String: RefEntry]) {
        self.tree = tree
        self.refs = refs
    }
}

/// Serializes merged iOS UI hierarchies into TEA's platform-neutral compact tree text grammar.
public enum CompactTreeFormatter {
    /// Tree line prefix format switch (A/B evaluation toggle; keep both branches until finalized):
    /// - `true` (active): depth-number prefix (`d0 `, `d1 `, ...) with zero leading indentation spaces.
    /// - `false` (legacy): 2-space indentation + `- ` (`- `, `  - `, ...).
    public static let useDepthPrefixFormat: Bool = true

    private static let inputTypes: Set<String> = ["TextField", "SecureTextField", "SearchField", "TextView"]
    private static let imageTypes: Set<String> = ["Image", "Icon"]
    internal static let scrollContainerTypes: Set<String> = ["ScrollView", "Table", "CollectionView", "WebView"]
    /// UIKit clipping/recycling containers whose off-screen subtrees are pruned by default
    /// (and whose descendants' bounds are neutralized under `includeInvisible: true` / discovery).
    /// Non-clipping structural wrappers (`Other`, `Group`, etc.) and `0x0` containers are exempt
    /// so scrolled `WKWebView` pages and shifted wrapper hierarchies keep their visible descendants.
    internal static let prunableOffscreenContainerTypes: Set<String> = [
        "Cell", "Table", "CollectionView", "ScrollView", "WebView",
    ]
    private static let hoistableWrapperTypes: Set<String> = ["Other", "Group", "LayoutArea", "ScrollArea"]
    /// UIKit interactive `UIAccessibilityTraits` bitmask (`button | link | keyboardKey | searchField | adjustable`).
    private static let interactiveTraitsMask: UInt64 = (1 << 0) | (1 << 1) | (1 << 5) | (1 << 10) | (1 << 12)

    private static let hostFilesystemPrefixes: [String] = [
        "/Users/", "/private/var/", "/var/", "/Library/",
        "/System/", "/Applications/", "/Volumes/", "/private/tmp/", "/tmp/",
    ]

    public static func selectWindows(
        _ windows: [IosWindowSnapshot],
        includeSystem: Bool
    ) -> [IosWindowSnapshot] {
        let filtered = windows.filter { win in
            includeSystem || !(win.type == .system && !win.focused)
        }
        return sortWindowsDescending(filtered)
    }

    public static func normalizeIdentifier(_ raw: String?) -> String? {
        guard let value = nonBlank(raw) else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("/") {
            if let markerRange = trimmed.range(of: ".app/", options: .backwards) {
                let suffix = String(trimmed[markerRange.upperBound...])
                if !suffix.isEmpty { return suffix }
            }
            if hostFilesystemPrefixes.contains(where: { trimmed.hasPrefix($0) }) {
                let strippedTrailing = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if let lastSlash = strippedTrailing.lastIndex(of: "/") {
                    let basename = String(strippedTrailing[strippedTrailing.index(after: lastSlash)...])
                    if !basename.isEmpty { return basename }
                }
            }
        }
        return value
    }

    /// Formats the given window snapshots into TEA compact tree text and component-bound
    /// deterministic 6-char base36 short-hash refs (`@[0-9a-z]{6}`).
    public static func formatWithRefs(
        windows: [IosWindowSnapshot],
        screenWidthPt: Double,
        screenHeightPt: Double,
        scale: Double,
        rotation: Int?,
        includeInvisible: Bool = false,
        existingUidToRef: [String: String] = [:],
        occupiedRefToUid: [String: String] = [:]
    ) -> FormattedTreeResult {
        let screenWidthPx = safeNonNegativeScaledPx(screenWidthPt, scale: scale)
        let screenHeightPx = safeNonNegativeScaledPx(screenHeightPt, scale: scale)
        let screenBounds = PixelBounds(left: 0, top: 0, right: screenWidthPx, bottom: screenHeightPx)
        let identifiedWindows = WindowPartitioner.assignStableWindowIds(windows)
        let sortedWindows = sortWindowsDescending(identifiedWindows)

        // First prepare all expanded windows so we collect every visible UID up front and
        // resolve refs purely from component identity (100% independent of traversal order).
        var preparedByWindow: [(win: IosWindowSnapshot, winBounds: PixelBounds?, roots: [ResolvedTreeNode])] = []
        preparedByWindow.reserveCapacity(sortedWindows.count)
        var visibleUids: [String] = []
        for (winIdx, win) in sortedWindows.enumerated() {
            let winBounds = windowBoundsPx(win, scale: scale, screenBounds: screenBounds)
            if win.isFiltered {
                preparedByWindow.append((win, winBounds, []))
                continue
            }
            let preparedRoots = prepareWindowTree(
                win,
                windowIndex: winIdx,
                // An empty or unknown window must not erase its visible descendants.
                winClip: winBounds.flatMap { $0.isEmpty ? nil : $0 } ?? screenBounds,
                scale: scale,
                includeInvisible: includeInvisible
            )
            collectVisibleUids(preparedRoots, includeInvisible: includeInvisible, into: &visibleUids)
            preparedByWindow.append((win, winBounds, preparedRoots))
        }

        let uidToRef = ShortRefHash.assignRefs(
            for: visibleUids,
            existingUidToRef: existingUidToRef,
            occupiedRefToUid: occupiedRefToUid
        )

        var lines: [String] = [formatHeader(widthPx: screenWidthPx, heightPx: screenHeightPx, rotation: rotation)]
        var refs: [String: RefEntry] = [:]

        for entry in preparedByWindow {
            let win = entry.win
            let winBounds = entry.winBounds
            let winId = win.id ?? WindowPartitioner.baseWindowId(
                windowContextID: win.windowContextID,
                type: win.type,
                layer: win.layer
            )
            var header = "[window id=\(winId) type=\(win.type.rawValue) layer=\(win.layer)"
            if let winBounds { header += " bounds=\(winBounds.formatted)" }
            if win.focused { header += " focused" }
            if win.isFiltered { header += " filtered" }
            header += "]"
            lines.append(header)
            if win.isFiltered { continue }

            appendSiblingGroup(
                entry.roots,
                window: win,
                depth: 0,
                parentAppId: nil,
                includeInvisible: includeInvisible,
                uidToRef: uidToRef,
                into: &lines,
                refs: &refs
            )
        }

        return FormattedTreeResult(tree: lines.joined(separator: "\n"), refs: refs)
    }

    // MARK: - Shared Internal Resolution Helpers

    private static func formatHeader(widthPx: Int, heightPx: Int, rotation: Int?) -> String {
        if let rotation {
            return "[\(widthPx)x\(heightPx) rotation=\(rotation)]"
        }
        return "[\(widthPx)x\(heightPx)]"
    }

    public static func sortWindowsDescending(_ windows: [IosWindowSnapshot]) -> [IosWindowSnapshot] {
        windows.sorted { $0.layer > $1.layer }
    }

    internal static func safeNonNegativeScaledPx(_ pt: Double, scale: Double) -> Int {
        guard pt.isFinite, pt > 0, scale.isFinite, scale > 0,
              let px = PixelBounds.safeRoundedInt(pt * scale)
        else {
            return 0
        }
        return max(0, px)
    }

    internal static func windowBoundsPx(
        _ win: IosWindowSnapshot,
        scale: Double,
        screenBounds: PixelBounds
    ) -> PixelBounds? {
        guard let rect = win.boundsPt, let raw = PixelBounds.measured(rect, scale: scale) else {
            return nil
        }
        return raw.isEmpty ? raw : raw.intersected(with: screenBounds)
    }

    internal static func resolveWindowRoots(
        _ win: IosWindowSnapshot,
        winClip: PixelBounds,
        scale: Double,
        includeInvisible: Bool = false,
        pruneOffscreenContainers: Bool = true
    ) -> [ResolvedTreeNode] {
        if let resolved = resolveNode(
            win.root,
            inheritedAppId: win.appId,
            parentVisible: true,
            clip: winClip,
            scale: scale,
            path: [0],
            inheritedOffscreen: false,
            inheritedOffscreenDirection: nil,
            includeInvisible: includeInvisible,
            pruneOffscreenContainers: pruneOffscreenContainers
        ) {
            return [resolved]
        }
        return []
    }

    internal static func prepareWindowTree(
        _ win: IosWindowSnapshot,
        windowIndex: Int,
        winClip: PixelBounds,
        scale: Double,
        includeInvisible: Bool = false
    ) -> [ResolvedTreeNode] {
        let resolved = resolveWindowRoots(
            win,
            winClip: winClip,
            scale: scale,
            includeInvisible: includeInvisible,
            pruneOffscreenContainers: !includeInvisible
        )
        let hoisted = hoistSemanticEmpty(resolved)
        return deduplicateWindowNodes(hoisted, windowIndex: windowIndex)
    }

    internal static func resolveNode(
        _ node: IosUiNode,
        inheritedAppId: String?,
        parentVisible: Bool = true,
        clip: PixelBounds,
        scale: Double,
        path: [Int],
        inheritedOffscreen: Bool = false,
        inheritedOffscreenDirection: String? = nil,
        includeInvisible: Bool = false,
        pruneOffscreenContainers: Bool = true
    ) -> ResolvedTreeNode? {
        let effectiveVisible = parentVisible && node.isVisible
        if !includeInvisible && !effectiveVisible { return nil }

        let fields = resolveSemanticFields(node)
        let effectiveAppId = nonBlank(node.appId) ?? nonBlank(inheritedAppId)
        let rawPx = PixelBounds.fromPt(node.frame, scale: scale)

        let boundsPx: PixelBounds
        let clippedEdges: [String]
        let offscreen: Bool
        let offscreenDirection: String?
        let clipped: Bool

        if inheritedOffscreen {
            boundsPx = .empty
            clippedEdges = []
            offscreen = true
            offscreenDirection = inheritedOffscreenDirection
            clipped = false
        } else if rawPx.isEmpty {
            boundsPx = rawPx
            clippedEdges = []
            offscreen = false
            offscreenDirection = nil
            clipped = false
        } else {
            let intersection = rawPx.intersected(with: clip)
            let (edges, offDir) = computeClippedEdges(raw: rawPx, clip: clip)
            if intersection.isEmpty {
                boundsPx = .empty
                clippedEdges = []
                offscreen = true
                offscreenDirection = offDir
                clipped = false
            } else {
                boundsPx = intersection
                clippedEdges = edges
                offscreen = false
                offscreenDirection = nil
                clipped = !edges.isEmpty
            }
        }

        let isOffscreenPrunableContainer = !rawPx.isEmpty && boundsPx.isEmpty &&
            prunableOffscreenContainerTypes.contains(fields.normalizedType)
        if pruneOffscreenContainers && (inheritedOffscreen || isOffscreenPrunableContainer) {
            return nil
        }

        let childInheritedOffscreen = inheritedOffscreen || isOffscreenPrunableContainer
        let childInheritedOffscreenDirection = childInheritedOffscreen
            ? (inheritedOffscreenDirection ?? offscreenDirection)
            : nil
        let childClip: PixelBounds
        if childInheritedOffscreen {
            childClip = .empty
        } else if scrollContainerTypes.contains(fields.normalizedType) && !boundsPx.isEmpty {
            childClip = boundsPx
        } else {
            childClip = clip
        }

        let resolvedChildren = node.children.enumerated().compactMap { idx, child in
            resolveNode(
                child,
                inheritedAppId: effectiveAppId,
                parentVisible: effectiveVisible,
                clip: childClip,
                scale: scale,
                path: path + [idx],
                inheritedOffscreen: childInheritedOffscreen,
                inheritedOffscreenDirection: childInheritedOffscreenDirection,
                includeInvisible: includeInvisible,
                pruneOffscreenContainers: pruneOffscreenContainers
            )
        }

        return ResolvedTreeNode(
            raw: node,
            fields: fields,
            effectiveAppId: effectiveAppId,
            effectiveVisible: effectiveVisible,
            rawBoundsPx: rawPx,
            boundsPx: boundsPx,
            clipped: clipped,
            clippedEdges: clippedEdges,
            offscreen: offscreen,
            offscreenDirection: offscreenDirection,
            inheritedOffscreen: inheritedOffscreen,
            path: path,
            children: resolvedChildren
        )
    }

    public static func normalizeElementType(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let stripped = trimmed.hasPrefix("XCUIElementType")
            ? String(trimmed.dropFirst("XCUIElementType".count))
            : trimmed
        let collapsed = stripped.split(whereSeparator: \.isWhitespace).joined(separator: "_")
        return collapsed.isEmpty ? "Other" : collapsed
    }

    internal static func resolveSemanticFields(_ node: IosUiNode) -> SemanticNodeFields {
        let type = normalizeElementType(node.elementType)
        let rawLabel = nonBlank(node.label)
        let rawTitle = nonBlank(node.title)
        let rawValue = nonBlank(node.value)
        let rawPlaceholder = nonBlank(node.placeholderValue)
        let normId = normalizeIdentifier(node.identifier)

        if inputTypes.contains(type) {
            let text: String? = (rawValue != nil && rawValue != rawPlaceholder) ? rawValue : nil
            let label: String?
            if let l = rawLabel, l != text {
                label = l
            } else if let t = rawTitle, t != text {
                label = t
            } else {
                label = nil
            }
            return SemanticNodeFields(
                normalizedType: type,
                text: text,
                label: label,
                normalizedIdentifier: normId,
                hint: rawPlaceholder,
                value: nil,
                checked: false,
                password: type == "SecureTextField"
            )
        }

        if imageTypes.contains(type) {
            let text = rawTitle
            let label = (rawLabel != text) ? rawLabel : nil
            let value = (rawValue != text && rawValue != label) ? rawValue : nil
            return SemanticNodeFields(
                normalizedType: type,
                text: text,
                label: label,
                normalizedIdentifier: normId,
                hint: nil,
                value: value,
                checked: false,
                password: false
            )
        }

        let text: String?
        let label: String?
        if let t = rawTitle, let l = rawLabel, t != l {
            text = t
            label = l
        } else {
            text = rawLabel ?? rawTitle
            label = nil
        }
        let value = (rawValue != text && rawValue != label) ? rawValue : nil

        return SemanticNodeFields(
            normalizedType: type,
            text: text,
            label: label,
            normalizedIdentifier: normId,
            hint: nil,
            value: value,
            checked: type == "Switch" && rawValue == "1",
            password: false
        )
    }

    internal static func computeClippedEdges(
        raw: PixelBounds,
        clip: PixelBounds
    ) -> (edges: [String], offscreen: String?) {
        if raw.isEmpty || clip.isEmpty { return ([], nil) }
        let l = max(raw.left, clip.left)
        let t = max(raw.top, clip.top)
        let r = min(raw.right, clip.right)
        let b = min(raw.bottom, clip.bottom)
        if l >= r || t >= b {
            if raw.top >= clip.bottom { return ([], "below") }
            if raw.bottom <= clip.top { return ([], "above") }
            if raw.left >= clip.right { return ([], "right") }
            if raw.right <= clip.left { return ([], "left") }
            return ([], nil)
        }
        var edges: [String] = []
        if raw.top < clip.top { edges.append("top") }
        if raw.bottom > clip.bottom { edges.append("bottom") }
        if raw.left < clip.left { edges.append("left") }
        if raw.right > clip.right { edges.append("right") }
        return (edges, nil)
    }

    public static func nonBlank(_ value: String?) -> String? {
        guard let value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
    }

    // MARK: - Single-Window Pruning & Serialization

    internal static func deduplicateWindowNodes(
        _ nodes: [ResolvedTreeNode],
        windowIndex: Int
    ) -> [ResolvedTreeNode] {
        var seen: Set<GhostNodeKey> = []
        func walk(_ list: [ResolvedTreeNode]) -> [ResolvedTreeNode] {
            var kept: [ResolvedTreeNode] = []
            kept.reserveCapacity(list.count)
            for node in list {
                let key = GhostNodeKey.make(
                    windowIndex: windowIndex,
                    normalizedType: node.fields.normalizedType,
                    text: node.fields.text,
                    label: node.fields.label,
                    identifier: node.fields.normalizedIdentifier,
                    value: node.fields.value,
                    bounds: node.boundsPx
                )
                if let key, !seen.insert(key).inserted {
                    kept.append(contentsOf: walk(node.children))
                } else {
                    kept.append(
                        ResolvedTreeNode(
                            raw: node.raw,
                            fields: node.fields,
                            effectiveAppId: node.effectiveAppId,
                            effectiveVisible: node.effectiveVisible,
                            rawBoundsPx: node.rawBoundsPx,
                            boundsPx: node.boundsPx,
                            clipped: node.clipped,
                            clippedEdges: node.clippedEdges,
                            offscreen: node.offscreen,
                            offscreenDirection: node.offscreenDirection,
                            inheritedOffscreen: node.inheritedOffscreen,
                            path: node.path,
                            children: walk(node.children)
                        )
                    )
                }
            }
            return kept
        }
        return walk(nodes)
    }

    internal static func hoistSemanticEmpty(_ nodes: [ResolvedTreeNode]) -> [ResolvedTreeNode] {
        var result: [ResolvedTreeNode] = []
        result.reserveCapacity(nodes.count)
        for node in nodes {
            let hoistedChildren = hoistSemanticEmpty(node.children)
            if shouldHoistEmptyWrapper(node) {
                result.append(contentsOf: hoistedChildren)
            } else {
                result.append(
                    ResolvedTreeNode(
                        raw: node.raw,
                        fields: node.fields,
                        effectiveAppId: node.effectiveAppId,
                        effectiveVisible: node.effectiveVisible,
                        rawBoundsPx: node.rawBoundsPx,
                        boundsPx: node.boundsPx,
                        clipped: node.clipped,
                        clippedEdges: node.clippedEdges,
                        offscreen: node.offscreen,
                        offscreenDirection: node.offscreenDirection,
                        inheritedOffscreen: node.inheritedOffscreen,
                        path: node.path,
                        children: hoistedChildren
                    )
                )
            }
        }
        return result
    }

    private static func shouldHoistEmptyWrapper(_ node: ResolvedTreeNode) -> Bool {
        guard hoistableWrapperTypes.contains(node.fields.normalizedType) else { return false }
        if (node.raw.traits & interactiveTraitsMask) != 0 { return false }
        if node.fields.normalizedIdentifier != nil { return false }
        if node.fields.text != nil || node.fields.label != nil || node.fields.value != nil || node.fields.hint != nil {
            return false
        }
        if node.fields.checked || node.fields.password { return false }
        if !node.raw.isEnabled || node.raw.hasFocus || node.raw.isSelected { return false }
        return true
    }

    private static func collectVisibleUids(
        _ nodes: [ResolvedTreeNode],
        includeInvisible: Bool,
        into out: inout [String]
    ) {
        for node in nodes {
            if !includeInvisible && !node.hasAnyVisibleBounds {
                continue
            }
            if node.isSelfVisibleOnScreen,
               let uid = nonBlank(node.raw.uid)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !uid.isEmpty
            {
                out.append(uid)
            }
            if !node.children.isEmpty {
                collectVisibleUids(node.children, includeInvisible: includeInvisible, into: &out)
            }
        }
    }

    private static func appendSiblingGroup(
        _ nodes: [ResolvedTreeNode],
        window: IosWindowSnapshot,
        depth: Int,
        parentAppId: String?,
        includeInvisible: Bool,
        uidToRef: [String: String],
        into lines: inout [String],
        refs: inout [String: RefEntry]
    ) {
        for node in nodes {
            if !includeInvisible && !node.hasAnyVisibleBounds {
                continue
            }
            let assignedRef: String?
            if node.isSelfVisibleOnScreen,
               let uid = nonBlank(node.raw.uid)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !uid.isEmpty,
               let ref = uidToRef[uid]
            {
                refs[ref] = RefEntry(
                    ref: ref,
                    uid: uid,
                    normalizedType: node.fields.normalizedType,
                    text: node.fields.text,
                    label: node.fields.label,
                    rawLabel: nonBlank(node.raw.label),
                    identifier: node.fields.normalizedIdentifier,
                    value: node.fields.value,
                    ownerPid: node.raw.ownerPid ?? window.ownerPid,
                    windowContextID: node.raw.windowContextID ?? window.windowContextID,
                    appId: node.effectiveAppId,
                    snapshotBoundsPx: node.boundsPx
                )
                assignedRef = ref
            } else {
                assignedRef = nil
            }
            lines.append(formatSingleNodeLine(node, depth: depth, parentAppId: parentAppId, ref: assignedRef))
            if !node.children.isEmpty {
                appendSiblingGroup(
                    node.children,
                    window: window,
                    depth: depth + 1,
                    parentAppId: node.effectiveAppId ?? parentAppId,
                    includeInvisible: includeInvisible,
                    uidToRef: uidToRef,
                    into: &lines,
                    refs: &refs
                )
            }
        }
    }

    private static func formatSingleNodeLine(
        _ node: ResolvedTreeNode,
        depth: Int,
        parentAppId: String?,
        ref: String?
    ) -> String {
        var parts: [String] = []
        let prefix: String
        if useDepthPrefixFormat {
            prefix = "d\(depth) "
        } else {
            // Legacy 2-space indented `- ` format (retained behind useDepthPrefixFormat).
            prefix = String(repeating: "  ", count: depth) + "- "
        }
        parts.append(ref.map { "\(prefix)\($0) \(node.fields.normalizedType)" } ?? "\(prefix)\(node.fields.normalizedType)")

        if let appId = node.effectiveAppId, !appId.isEmpty, appId != parentAppId {
            parts.append("app-id=\"\(escapeQuoted(appId))\"")
        }
        if let text = node.fields.text, !text.isEmpty {
            parts.append("text=\"\(escapeQuoted(text))\"")
        }
        if let label = node.fields.label, !label.isEmpty {
            parts.append("label=\"\(escapeQuoted(label))\"")
        }
        if let id = node.fields.normalizedIdentifier {
            parts.append("id=\"\(escapeQuoted(id))\"")
        }
        if let hint = node.fields.hint, !hint.isEmpty {
            parts.append("hint=\"\(escapeQuoted(hint))\"")
        }
        if let value = node.fields.value, !value.isEmpty {
            parts.append("value=\"\(escapeQuoted(value))\"")
        }
        if node.fields.checked { parts.append("checked") }
        if !node.raw.isEnabled { parts.append("disabled") }
        if node.raw.hasFocus { parts.append("focused") }
        if node.fields.password { parts.append("password") }
        if node.raw.isSelected { parts.append("selected") }
        if !node.effectiveVisible { parts.append("invisible") }

        if node.offscreen {
            if let dir = node.offscreenDirection, !dir.isEmpty {
                parts.append("offscreen=\(dir)")
            } else {
                parts.append("offscreen")
            }
        } else if !node.clippedEdges.isEmpty {
            parts.append("clipped=\(node.clippedEdges.joined(separator: ","))")
        } else if node.clipped {
            parts.append("clipped")
        }

        parts.append(node.boundsPx.formatted)
        return parts.joined(separator: " ")
    }

    internal static func escapeQuoted(_ value: String) -> String {
        var out = String()
        out.reserveCapacity(value.count)
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x5C: out.append("\\\\")
            case 0x22: out.append("\\\"")
            case 0x0A: out.append("\\n")
            case 0x0D: out.append("\\r")
            case 0x09: out.append("\\t")
            case 0x20...0xD7FF, 0xE000...0x10FFFF:
                out.unicodeScalars.append(scalar)
            default:
                out.append("?")
            }
        }
        return out
    }
}
