import Foundation

/// Pure-Swift cross-window occlusion guard rejecting taps covered by keyboards or focused upper overlays.
public enum OcclusionChecker {
    /// Checks whether tapping the clamped center of `targetBoundsPt` in `targetWindow` is occluded by any higher Z-layer window.
    public static func checkCrossWindowOcclusion(
        targetWindow: IosWindowSnapshot,
        targetBoundsPt: IosRectPt,
        targetDescription: String = "element",
        allWindows: [IosWindowSnapshot],
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0,
        scale: Double = 1.0
    ) throws {
        let safeScale = (scale.isFinite && scale > 0) ? scale : 1.0
        let targetBoundsPx = PixelBounds.fromPt(targetBoundsPt, scale: safeScale)
        guard !targetBoundsPx.isEmpty else { return }
        let (tapPxX, tapPxY) = WindowPartitioner.clampedCenterPx(of: targetBoundsPx)
        let screenWidthPx = screenWidthPt > 0 ? CompactTreeFormatter.safeNonNegativeScaledPx(screenWidthPt, scale: safeScale) : 0
        let screenHeightPx = screenHeightPt > 0 ? CompactTreeFormatter.safeNonNegativeScaledPx(screenHeightPt, scale: safeScale) : 0

        try checkCrossWindowOcclusion(
            targetLayer: targetWindow.layer,
            targetType: targetWindow.type,
            targetAppId: targetWindow.appId,
            targetDescription: targetDescription,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            allWindows: allWindows,
            screenWidthPx: screenWidthPx,
            screenHeightPx: screenHeightPx,
            scale: safeScale
        )
    }

    /// Checks whether tapping `(tapPxX, tapPxY)` on a matched selector node is occluded by any higher Z-layer window.
    public static func checkCrossWindowOcclusion(
        match: MatchedNode,
        tapPxX: Int,
        tapPxY: Int,
        allWindows: [IosWindowSnapshot],
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double
    ) throws {
        try checkCrossWindowOcclusion(
            targetLayer: match.windowLayer,
            targetType: match.windowType,
            targetAppId: match.appId,
            targetDescription: match.description,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            allWindows: allWindows,
            screenWidthPx: screenWidthPx,
            screenHeightPx: screenHeightPx,
            scale: scale
        )
    }

    private static func checkCrossWindowOcclusion(
        targetLayer: Int,
        targetType: IosWindowType,
        targetAppId: String?,
        targetDescription: String,
        tapPxX: Int,
        tapPxY: Int,
        allWindows: [IosWindowSnapshot],
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double
    ) throws {
        let hasScreenClip = screenWidthPx > 0 && screenHeightPx > 0
        let screenBounds = PixelBounds(left: 0, top: 0, right: max(0, screenWidthPx), bottom: max(0, screenHeightPx))

        let sortedWindows = CompactTreeFormatter.sortWindowsDescending(allWindows)
        for win in sortedWindows {
            if win.layer == targetLayer && win.type == targetType && win.appId == targetAppId {
                continue
            }
            guard let rectPt = win.boundsPt, !rectPt.isEmpty else {
                continue
            }
            let rawWinBoundsPx = PixelBounds.fromPt(rectPt, scale: scale)
            let winBoundsPx = hasScreenClip ? rawWinBoundsPx.intersected(with: screenBounds) : rawWinBoundsPx
            guard !winBoundsPx.isEmpty else { continue }
            guard tapPxX >= winBoundsPx.left, tapPxX < winBoundsPx.right,
                  tapPxY >= winBoundsPx.top, tapPxY < winBoundsPx.bottom else {
                continue
            }

            if win.type == .ime {
                if targetType != .ime && win.layer > targetLayer {
                    throw HelperCommandError(
                        code: .targetOccluded,
                        message: "Target [\(targetDescription)] is covered by the active soft keyboard (\(winBoundsPx.formatted)). Dismiss the keyboard or scroll the target into view before tapping."
                    )
                }
                continue
            }

            if win.type == .system && !win.focused {
                continue
            }

            if win.layer > targetLayer {
                let isFullScreen = hasScreenClip &&
                    Double(winBoundsPx.width) >= Double(screenWidthPx) * 0.95 &&
                    Double(winBoundsPx.height) >= Double(screenHeightPx) * 0.95
                if isFullScreen && !win.focused {
                    continue
                }
                let occluderName = win.appId ?? "system overlay"
                throw HelperCommandError(
                    code: .targetOccluded,
                    message: "Target [\(targetDescription)] is covered by upper window \(occluderName) (\(winBoundsPx.formatted)). Handle or dismiss the overlay before tapping."
                )
            }
        }
    }
}
