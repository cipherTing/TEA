import Foundation

/// Safe area margins in physical screen pixels (`px`).
public struct SafeAreaInsetsPx: Codable, Equatable, Sendable {
    public var top: Int
    public var bottom: Int
    public var left: Int
    public var right: Int

    public static let zero = SafeAreaInsetsPx(top: 0, bottom: 0, left: 0, right: 0)

    public init(top: Int = 0, bottom: Int = 0, left: Int = 0, right: Int = 0) {
        self.top = top
        self.bottom = bottom
        self.left = left
        self.right = right
    }
}

/// Safe-area clamping and pixel-to-point conversion for iOS Simulator gestures.
public enum SafeAreaGeometry {
    /// Clamps swipe endpoints into `[insets.left, screenWidthPx - insets.right]` and
    /// `[insets.top, screenHeightPx - insets.bottom]`. Emits an explicit warning naming
    /// both requested and executed pixel coordinates whenever any coordinate changes.
    public static func clampSwipe(
        x1: Int,
        y1: Int,
        x2: Int,
        y2: Int,
        screenWidthPx: Int,
        screenHeightPx: Int,
        insets: SafeAreaInsetsPx
    ) -> (x1: Int, y1: Int, x2: Int, y2: Int, warning: String?) {
        let cx1 = clampAxis(x1, minInset: insets.left, maxInset: insets.right, span: screenWidthPx)
        let cy1 = clampAxis(y1, minInset: insets.top, maxInset: insets.bottom, span: screenHeightPx)
        let cx2 = clampAxis(x2, minInset: insets.left, maxInset: insets.right, span: screenWidthPx)
        let cy2 = clampAxis(y2, minInset: insets.top, maxInset: insets.bottom, span: screenHeightPx)

        if cx1 == x1 && cy1 == y1 && cx2 == x2 && cy2 == y2 {
            return (x1, y1, x2, y2, nil)
        }

        let warning =
            "Swipe coordinates clamped to safe area: " +
            "requested (\(x1),\(y1))->(\(x2),\(y2)), " +
            "executed (\(cx1),\(cy1))->(\(cx2),\(cy2))."
        return (cx1, cy1, cx2, cy2, warning)
    }

    /// Converts physical pixels (`px`) to logical points (`pt`) using the display scale factor.
    public static func pxToPt(_ px: Int, scale: Double) -> Double {
        guard scale.isFinite, scale > 0 else { return Double(px) }
        return Double(px) / scale
    }

    private static func clampAxis(_ value: Int, minInset: Int, maxInset: Int, span: Int) -> Int {
        guard span > 0 else { return max(0, value) }
        let low = max(0, minInset)
        let high = max(0, span - max(0, maxInset))
        if low <= high {
            return min(max(value, low), high)
        }
        // Fallback when safe area insets consume the full span.
        return span / 2
    }
}
