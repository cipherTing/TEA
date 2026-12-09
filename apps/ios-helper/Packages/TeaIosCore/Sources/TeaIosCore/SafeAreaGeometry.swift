import Foundation

/// Pixel-to-point coordinate conversion for iOS Simulator gestures.
public enum SafeAreaGeometry {
    /// Converts physical pixels (`px`) to logical points (`pt`) using the display scale factor.
    public static func pxToPt(_ px: Int, scale: Double) -> Double {
        guard scale.isFinite, scale > 0 else { return Double(px) }
        return Double(px) / scale
    }
}
