import Foundation

/// Pure-Swift orientation mapping and SpringBoard portrait coordinate inversion.
/// Keeps all `px <-> pt` and landscape rotation math strictly inside `apps/ios-helper`.
public enum OrientationGeometry {
    /// Maps `UIDeviceOrientation.rawValue` to clockwise rotation degrees (`0`, `90`, `180`, `270`).
    /// Returns `nil` for `.unknown` (`0`), `.faceUp` (`5`), `.faceDown` (`6`), or unmapped values
    /// instead of fabricating an orientation.
    ///
    /// Note: `UIDeviceOrientation.landscapeLeft (3)` corresponds to `UIInterfaceOrientation.landscapeRight` (`90° CW`),
    /// and `UIDeviceOrientation.landscapeRight (4)` corresponds to `UIInterfaceOrientation.landscapeLeft` (`270° CW`).
    public static func clockwiseRotationDegrees(deviceOrientationRaw: Int) -> Int? {
        switch deviceOrientationRaw {
        case 1: return 0
        case 3: return 90
        case 2: return 180
        case 4: return 270
        default: return nil
        }
    }

    /// Converts a point in the foreground application's rotated logical-point coordinate space
    /// into SpringBoard's unrotated portrait logical-point coordinate space (mirrors WDA `FBMathUtils`).
    public static func toSpringboardPortraitPt(
        pointPt: IosPointPt,
        appWidthPt: Double,
        appHeightPt: Double,
        rotationDegrees: Int
    ) -> IosPointPt {
        let normalized = ((rotationDegrees % 360) + 360) % 360
        switch normalized {
        case 90:
            // W_p = appHeightPt: portraitX = W_p - y, portraitY = x
            return IosPointPt(x: appHeightPt - pointPt.y, y: pointPt.x)
        case 270:
            // H_p = appWidthPt: portraitX = y, portraitY = H_p - x
            return IosPointPt(x: pointPt.y, y: appWidthPt - pointPt.x)
        case 180:
            return IosPointPt(x: appWidthPt - pointPt.x, y: appHeightPt - pointPt.y)
        default:
            return pointPt
        }
    }
}
