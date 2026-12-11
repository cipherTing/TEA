import Foundation

/// A UI subtree extracted from an application or SpringBoard snapshot together with its screen-space bounds.
public struct ExtractedNode: Equatable, Sendable {
    public let node: IosUiNode
    public let screenFramePt: IosRectPt

    public init(node: IosUiNode, screenFramePt: IosRectPt) {
        self.node = node
        self.screenFramePt = screenFramePt
    }
}

/// Partitioned SpringBoard hierarchy separating keyboards, blocking alerts/sheets, notification banners, and chrome.
public struct SpringBoardPartition: Equatable, Sendable {
    public let keyboards: [ExtractedNode]
    public let blockingOverlays: [ExtractedNode]
    public let banners: [ExtractedNode]
    public let chromeRoot: IosUiNode?

    public init(
        keyboards: [ExtractedNode],
        blockingOverlays: [ExtractedNode],
        banners: [ExtractedNode],
        chromeRoot: IosUiNode?
    ) {
        self.keyboards = keyboards
        self.blockingOverlays = blockingOverlays
        self.banners = banners
        self.chromeRoot = chromeRoot
    }
}

/// Pure-Swift SpringBoard/app window partitioning, keyboard deduplication, lock-screen detection, and geometry utilities.
public enum WindowPartitioner {
    private static let lockScreenIdentifierMarkers = [
        "lockscreen-date-view",
        "lockscreen",
        "coversheet",
        "cover-sheet",
        "passcodelock",
    ]

    /// Partitions a SpringBoard tree into keyboards, blocking overlays (Alert/Sheet/Dialog),
    /// notification banners, and remaining system chrome while propagating cross-process offsets.
    public static func partitionSpringBoardNode(
        _ root: IosUiNode,
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0,
        rootOffsetPt: IosPointPt = .zero
    ) -> SpringBoardPartition {
        var keyboards: [ExtractedNode] = []
        var overlays: [ExtractedNode] = []
        var banners: [ExtractedNode] = []

        func walk(_ node: IosUiNode, inheritedOffset: IosPointPt) -> IosUiNode? {
            let effectiveOffset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
            let screenFrame = shiftedRectPt(node.frame, offset: effectiveOffset)

            if node.elementType == "Keyboard" {
                if let visibleFrame = visibleKeyboardScreenFrame(
                    node,
                    effectiveOffset: effectiveOffset,
                    screenWidthPt: screenWidthPt,
                    screenHeightPt: screenHeightPt
                ) {
                    keyboards.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: visibleFrame))
                }
                return nil
            }
            if ["Alert", "Sheet", "Dialog"].contains(node.elementType) && !screenFrame.isEmpty {
                overlays.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                return nil
            }
            if isNotificationBannerNode(
                node,
                screenFrame: screenFrame,
                screenWidthPt: screenWidthPt,
                screenHeightPt: screenHeightPt
            ) {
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

        let remaining = walk(root, inheritedOffset: rootOffsetPt)
        return SpringBoardPartition(
            keyboards: keyboards,
            blockingOverlays: overlays,
            banners: banners,
            chromeRoot: remaining
        )
    }

    /// Extracts all visible on-screen `Keyboard` subtrees from an application hierarchy and prunes emptied `Window` wrappers.
    /// Off-screen `Keyboard` subtrees (e.g. iOS Simulator with hardware keyboard attached) are stripped from the app
    /// hierarchy without being reported as visible keyboards.
    public static func extractKeyboards(
        from root: IosUiNode,
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0,
        rootOffsetPt: IosPointPt = .zero
    ) -> (cleanedRoot: IosUiNode?, keyboards: [ExtractedNode]) {
        var keyboards: [ExtractedNode] = []

        func strip(_ node: IosUiNode, inheritedOffset: IosPointPt) -> IosUiNode? {
            let effectiveOffset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
            if node.elementType == "Keyboard" {
                if let visibleFrame = visibleKeyboardScreenFrame(
                    node,
                    effectiveOffset: effectiveOffset,
                    screenWidthPt: screenWidthPt,
                    screenHeightPt: screenHeightPt
                ) {
                    keyboards.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: visibleFrame))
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

        let cleaned = strip(root, inheritedOffset: rootOffsetPt)
        return (cleaned, keyboards)
    }

    /// Deduplicates overlapping keyboard subtrees (overlap ratio >= 0.5 of the smaller rect),
    /// preferring the candidate with more interactive `Key`/`Button` leaf nodes.
    public static func deduplicateKeyboards(_ candidates: [ExtractedNode]) -> [ExtractedNode] {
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

    /// Detects visible SpringBoard CoverSheet / lock screen markers (`lockscreen-date-view`, `CoverSheet`, etc.).
    public static func containsLockScreenMarker(in root: IosUiNode) -> Bool {
        guard root.isVisible else { return false }
        if let rawId = root.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawId.isEmpty
        {
            let hasContent = !root.frame.isEmpty || root.children.contains(where: \.isVisible)
            if hasContent {
                let lowered = rawId.lowercased()
                if lockScreenIdentifierMarkers.contains(where: { lowered.contains($0) }) {
                    return true
                }
            }
        }
        for child in root.children {
            if containsLockScreenMarker(in: child) {
                return true
            }
        }
        return false
    }

    /// Computes the integer center point of `bounds`, clamped strictly within `[left, right) x [top, bottom)`.
    public static func clampedCenterPx(of bounds: PixelBounds) -> (Int, Int) {
        let rawX = (bounds.left + bounds.right) / 2
        let rawY = (bounds.top + bounds.bottom) / 2
        let x = bounds.right > bounds.left ? min(max(rawX, bounds.left), bounds.right - 1) : bounds.left
        let y = bounds.bottom > bounds.top ? min(max(rawY, bounds.top), bounds.bottom - 1) : bounds.top
        return (x, y)
    }

    /// Collects readable text (`title`, `label`, `value`) across a subtree, deduplicating adjacent repeats.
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
            for child in current.children {
                collect(child)
            }
        }
        collect(node)
        return parts.joined(separator: " ")
    }

    /// Returns the bounding union of all non-empty point rectangles, or `nil` if none are non-empty.
    public static func unionRectPt(_ rects: [IosRectPt]) -> IosRectPt? {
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

    /// Returns the bounding union of two optional point rectangles.
    public static func unionRectPt(_ a: IosRectPt?, _ b: IosRectPt?) -> IosRectPt? {
        unionRectPt([a, b].compactMap { $0 })
    }

    // MARK: - Private Helpers

    /// Resolves the visible on-screen bounds of a `Keyboard` subtree within the screen viewport.
    /// Returns `nil` when the keyboard has no visible on-screen area or when all its `Key`/`Button`
    /// descendants lie outside the viewport (e.g. iOS Simulator with hardware keyboard attached).
    private static func visibleKeyboardScreenFrame(
        _ keyboardNode: IosUiNode,
        effectiveOffset: IosPointPt,
        screenWidthPt: Double,
        screenHeightPt: Double
    ) -> IosRectPt? {
        guard keyboardNode.isVisible else { return nil }

        let viewport: IosRectPt? = (
            screenWidthPt.isFinite && screenWidthPt > 0 &&
            screenHeightPt.isFinite && screenHeightPt > 0
        ) ? IosRectPt(x: 0, y: 0, width: screenWidthPt, height: screenHeightPt) : nil

        let kbScreenFrame = shiftedRectPt(keyboardNode.frame, offset: effectiveOffset)
        let clippedKb = clipRectPt(kbScreenFrame, to: viewport)

        var hasInteractiveDescendants = false
        var visibleInteractiveRects: [IosRectPt] = []
        var hasNonEmptyLeafDescendants = false
        var visibleLeafRects: [IosRectPt] = []
        var visibleSemanticLeafRects: [IosRectPt] = []

        func inspectDescendants(_ node: IosUiNode, inheritedOffset: IosPointPt) {
            for child in node.children {
                guard child.isVisible else { continue }
                let childOffset = child.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
                let childRect = shiftedRectPt(child.frame, offset: childOffset)
                let clippedChild = clipRectPt(childRect, to: viewport)

                if child.elementType == "Key" || child.elementType == "Button" {
                    hasInteractiveDescendants = true
                    if let clippedChild {
                        visibleInteractiveRects.append(clippedChild)
                    }
                }

                if child.children.isEmpty {
                    if !childRect.isEmpty {
                        hasNonEmptyLeafDescendants = true
                        if let clippedChild {
                            let isFullScreenBackdrop = viewport.map {
                                coversNearlyFullScreen(clippedChild, viewport: $0)
                            } ?? false
                            if !isFullScreenBackdrop {
                                visibleLeafRects.append(clippedChild)
                                if hasSemanticContent(child) {
                                    visibleSemanticLeafRects.append(clippedChild)
                                }
                            }
                        }
                    }
                } else {
                    inspectDescendants(child, inheritedOffset: childOffset)
                }
            }
        }

        inspectDescendants(keyboardNode, inheritedOffset: effectiveOffset)

        // Standard iOS software keyboards expose `Key`/`Button` descendants: require at least one
        // visible key/button intersecting the viewport (mirrors Appium's on-screen keyboard check).
        if hasInteractiveDescendants {
            guard let keysUnion = unionRectPt(visibleInteractiveRects) else {
                return nil
            }
            let contentUnion = unionRectPt(visibleInteractiveRects + visibleSemanticLeafRects) ?? keysUnion
            if let clippedKb,
               !(viewport.map { coversNearlyFullScreen(clippedKb, viewport: $0) } ?? false)
            {
                return unionRectPt(clippedKb, contentUnion)
            }
            return contentUnion
        }

        // Custom keyboards without `Key`/`Button` nodes: require visible non-backdrop leaf content.
        if hasNonEmptyLeafDescendants {
            guard let leavesUnion = unionRectPt(visibleLeafRects) else {
                return nil
            }
            if let clippedKb,
               !(viewport.map { coversNearlyFullScreen(clippedKb, viewport: $0) } ?? false)
            {
                return unionRectPt(clippedKb, leavesUnion)
            }
            return leavesUnion
        }

        // Leaf `Keyboard` node with no children: accept only if on-screen and not a full-screen empty wrapper.
        guard let clippedKb else { return nil }
        if let viewport, coversNearlyFullScreen(clippedKb, viewport: viewport) {
            return nil
        }
        return clippedKb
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

    private static func coversNearlyFullScreen(_ rect: IosRectPt, viewport: IosRectPt) -> Bool {
        guard !rect.isEmpty, !viewport.isEmpty else { return false }
        return rect.width >= viewport.width * 0.85 && rect.height >= viewport.height * 0.85
    }

    private static func hasSemanticContent(_ node: IosUiNode) -> Bool {
        for candidate in [node.label, node.title, node.value, node.identifier] {
            if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return true
            }
        }
        return false
    }

    private static func isNotificationBannerNode(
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

    private static func makeExtractedNode(
        _ node: IosUiNode,
        effectiveOffset: IosPointPt,
        screenFrame: IosRectPt
    ) -> ExtractedNode {
        var extracted = node
        let hasNonZeroOffset = abs(effectiveOffset.x) > 0.001 || abs(effectiveOffset.y) > 0.001
        extracted.crossProcessWindowOffset = hasNonZeroOffset ? effectiveOffset : nil
        return ExtractedNode(node: extracted, screenFramePt: screenFrame)
    }

    private static func shiftedRectPt(_ rect: IosRectPt, offset: IosPointPt) -> IosRectPt {
        guard !rect.isEmpty, offset.isFinite else { return rect }
        return IosRectPt(
            x: rect.x + offset.x,
            y: rect.y + offset.y,
            width: rect.width,
            height: rect.height
        )
    }

    private static func framesOverlapSignificantly(_ a: IosRectPt, _ b: IosRectPt) -> Bool {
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

    private static func countKeyboardLeafNodes(in node: IosUiNode) -> Int {
        var count = (node.elementType == "Key" || node.elementType == "Button") ? 1 : 0
        for child in node.children {
            count += countKeyboardLeafNodes(in: child)
        }
        return count
    }
}
