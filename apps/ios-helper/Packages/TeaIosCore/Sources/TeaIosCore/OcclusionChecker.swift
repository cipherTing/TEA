import Foundation

/// Single-element live attribute probe returned by Apple AX `attributesForElement:`
/// (`[VisiblePoint, IsVisible, WindowContextId, Frame, IsValid, ElementType, Label, Identifier]`).
public struct ElementProbeResult: Equatable, Sendable {
    public let isValid: Bool
    public let isVisible: Bool?
    public let visiblePointPt: IosPointPt?
    public let framePt: IosRectPt
    public let pid: Int32
    public let windowContextID: Int64
    public let normalizedType: String?
    public let label: String?
    public let identifier: String?

    public init(
        isValid: Bool,
        isVisible: Bool?,
        visiblePointPt: IosPointPt?,
        framePt: IosRectPt,
        pid: Int32 = 0,
        windowContextID: Int64 = 0,
        normalizedType: String? = nil,
        label: String? = nil,
        identifier: String? = nil
    ) {
        self.isValid = isValid
        self.isVisible = isVisible
        self.visiblePointPt = visiblePointPt
        self.framePt = framePt
        self.pid = pid
        self.windowContextID = windowContextID
        self.normalizedType = normalizedType
        self.label = label
        self.identifier = identifier
    }
}

/// Error-path OS hit-test observation returned by `_XCT_requestElementAtPoint:`.
public struct HitTestObservation: Equatable, Sendable {
    public let pid: Int32
    public let windowContextID: Int64
    public let bundleId: String?

    public init(pid: Int32, windowContextID: Int64 = 0, bundleId: String? = nil) {
        self.pid = pid
        self.windowContextID = windowContextID
        self.bundleId = bundleId
    }
}

/// Verified tap geometry in app-orientation logical points and physical screen pixels.
public struct ResolvedTapPoint: Equatable, Sendable {
    public let tapPxX: Int
    public let tapPxY: Int
    public let screenPt: IosPointPt
    public let boundsPx: PixelBounds

    public init(tapPxX: Int, tapPxY: Int, screenPt: IosPointPt, boundsPx: PixelBounds) {
        self.tapPxX = tapPxX
        self.tapPxY = tapPxY
        self.screenPt = screenPt
        self.boundsPx = boundsPx
    }
}

/// Pure-Swift click-time visibility, liveness, and occlusion evaluator backed by single-element
/// Apple AX attributes (`IsVisible` + `VisiblePoint`), with cross-window hit-test diagnostics.
public enum OcclusionChecker {
    /// Computes visible clipped pixel bounds of a probed element (raw portrait `XC_kAXXCAttributeFrame`)
    /// against the live rotated screen viewport.
    public static func liveClippedBoundsPx(
        framePt: IosRectPt,
        screenWidthPt: Double? = nil,
        screenHeightPt: Double? = nil,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int? = nil
    ) -> PixelBounds {
        let appFramePt: IosRectPt
        if let rot = rotation, rot != 0 {
            let appW = screenWidthPt ?? OrientationGeometry.pxToPt(screenWidthPx, scale: scale)
            let appH = screenHeightPt ?? OrientationGeometry.pxToPt(screenHeightPx, scale: scale)
            appFramePt = OrientationGeometry.fromSpringboardPortraitRect(
                portraitRect: framePt,
                appWidthPt: appW,
                appHeightPt: appH,
                rotationDegrees: rot
            )
        } else {
            appFramePt = framePt
        }
        let screenBounds = PixelBounds(left: 0, top: 0, right: max(0, screenWidthPx), bottom: max(0, screenHeightPx))
        return PixelBounds.fromPt(appFramePt, scale: scale).intersected(with: screenBounds)
    }

    /// Applies an explicit physical pixel offset relative to an element's default center,
    /// rejecting non-finite offsets or resulting points outside `[0, screenWidthPx) x [0, screenHeightPx)`.
    public static func applyPixelOffset(
        centerPxX: Int,
        centerPxY: Int,
        offsetPxX: Double,
        offsetPxY: Double,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double
    ) throws -> (tapPxX: Int, tapPxY: Int, screenPt: IosPointPt) {
        guard offsetPxX.isFinite && offsetPxY.isFinite else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "offset_x and offset_y must be finite numbers."
            )
        }
        guard scale.isFinite && scale > 0, screenWidthPx > 0, screenHeightPx > 0 else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Physical display dimensions unavailable for click offset."
            )
        }
        let rawX = Double(centerPxX) + offsetPxX
        let rawY = Double(centerPxY) + offsetPxY
        guard
            let targetPxX = PixelBounds.safeRoundedInt(rawX),
            let targetPxY = PixelBounds.safeRoundedInt(rawY)
        else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "Offset click point is out of numeric range."
            )
        }
        guard
            rawX >= 0, rawY >= 0,
            rawX < Double(screenWidthPx), rawY < Double(screenHeightPx),
            targetPxX >= 0, targetPxY >= 0,
            targetPxX < screenWidthPx, targetPxY < screenHeightPx
        else {
            let reportX = rawX < 0 ? Int(floor(rawX)) : targetPxX
            let reportY = rawY < 0 ? Int(floor(rawY)) : targetPxY
            throw HelperCommandError(
                code: .invalidArgument,
                message: "Offset click point (\(reportX),\(reportY)) is outside \(screenWidthPx)x\(screenHeightPx) pixels."
            )
        }
        let screenPt = IosPointPt(
            x: OrientationGeometry.pxToPt(targetPxX, scale: scale),
            y: OrientationGeometry.pxToPt(targetPxY, scale: scale)
        )
        return (targetPxX, targetPxY, screenPt)
    }

    /// Evaluates a single-element `attributesForElement:` probe to resolve an unoccluded tap point.
    ///
    /// Note: Raw `XC_kAXXCAttributeFrame` and `XC_kAXXCAttributeVisiblePoint` returned by
    /// `attributesForElement:` live in untransformed portrait logical points; this method transforms
    /// them into app-orientation coordinates via `OrientationGeometry.fromSpringboardPortrait*`
    /// whenever `rotation` is non-zero.
    ///
    /// - Rejects invalid or off-screen elements with `.staleElement`.
    /// - When an explicit non-zero pixel offset (`offsetPxX` / `offsetPxY`) is supplied, taps `center + offset`
    ///   (validating screen bounds without clamping) and does not let Apple's `visiblePointPt` override it.
    /// - Otherwise uses Apple's exposed `visiblePointPt` (when `isVisible != false`, valid, and inside the element's
    ///   clipped bounds) so partially covered controls tap their visible sub-region rather than a blocked center.
    /// - Always verifies the resolved tap point via `fetchOccluder` (`_XCT_requestElementAtPoint:`) and rejects ONLY
    ///   confirmed cross-process (e.g. `SpringBoard` alert / `InputUI` keyboard — where in-process `IsVisible` can
    ///   still report `true`!) or same-process cross-window occlusion where the hit window is not confirmed to lie
    ///   strictly below the target window (`hitLayer < targetLayer`, queried lazily via `fetchWindowLayers`);
    ///   same-window hits (such as transparent enlarged hit-area buttons) pass cleanly.
    public static func resolveTapPoint(
        probe: ElementProbeResult,
        targetDescription: String,
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        screenWidthPt: Double,
        screenHeightPt: Double,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int? = nil,
        offsetPxX: Double = 0,
        offsetPxY: Double = 0,
        fetchOccluder: ((_ tapScreenPt: IosPointPt) -> HitTestObservation?)? = nil,
        fetchWindowLayers: (() -> [Int64: Int]?)? = nil
    ) throws -> ResolvedTapPoint {
        guard offsetPxX.isFinite && offsetPxY.isFinite else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "offset_x and offset_y must be finite numbers."
            )
        }
        guard probe.isValid else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Target [\(targetDescription)] is no longer valid in the current UI."
            )
        }

        let boundsPx = liveClippedBoundsPx(
            framePt: probe.framePt,
            screenWidthPt: screenWidthPt,
            screenHeightPt: screenHeightPt,
            screenWidthPx: screenWidthPx,
            screenHeightPx: screenHeightPx,
            scale: scale,
            rotation: rotation
        )
        guard !boundsPx.isEmpty else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Target [\(targetDescription)] is no longer visible within the screen bounds."
            )
        }

        let (centerPxX, centerPxY) = boundsPx.clampedCenterPx
        let hasOffset = offsetPxX != 0 || offsetPxY != 0

        var resolved: ResolvedTapPoint
        if hasOffset {
            let shifted = try applyPixelOffset(
                centerPxX: centerPxX,
                centerPxY: centerPxY,
                offsetPxX: offsetPxX,
                offsetPxY: offsetPxY,
                screenWidthPx: screenWidthPx,
                screenHeightPx: screenHeightPx,
                scale: scale
            )
            resolved = ResolvedTapPoint(
                tapPxX: shifted.tapPxX,
                tapPxY: shifted.tapPxY,
                screenPt: shifted.screenPt,
                boundsPx: boundsPx
            )
        } else {
            let centerScreenPt = IosPointPt(
                x: OrientationGeometry.pxToPt(centerPxX, scale: scale),
                y: OrientationGeometry.pxToPt(centerPxY, scale: scale)
            )
            resolved = ResolvedTapPoint(
                tapPxX: centerPxX,
                tapPxY: centerPxY,
                screenPt: centerScreenPt,
                boundsPx: boundsPx
            )

            // Prefer Apple's exposed VisiblePoint (transformed from portrait to app-orientation pt)
            // when the element is visible and the point falls inside both the screen viewport and clipped bounds.
            if probe.isVisible != false, let rawVp = probe.visiblePointPt, rawVp.isFinite {
                let vp: IosPointPt
                if let rot = rotation, rot != 0 {
                    vp = OrientationGeometry.fromSpringboardPortraitPt(
                        portraitPt: rawVp,
                        appWidthPt: screenWidthPt,
                        appHeightPt: screenHeightPt,
                        rotationDegrees: rot
                    )
                } else {
                    vp = rawVp
                }
                if vp.isFinite,
                   vp.x >= 0, vp.y >= 0,
                   vp.x < screenWidthPt, vp.y < screenHeightPt,
                   let vpPxX = PixelBounds.safeRoundedInt(vp.x * scale),
                   let vpPxY = PixelBounds.safeRoundedInt(vp.y * scale),
                   vpPxX >= 0, vpPxY >= 0,
                   vpPxX < screenWidthPx, vpPxY < screenHeightPx,
                   vpPxX >= boundsPx.left, vpPxX <= boundsPx.right,
                   vpPxY >= boundsPx.top, vpPxY <= boundsPx.bottom
                {
                    resolved = ResolvedTapPoint(tapPxX: vpPxX, tapPxY: vpPxY, screenPt: vp, boundsPx: boundsPx)
                }
            }
        }

        // Always verify OS-wide hit-test at the final tap coordinate: in-process AX `IsVisible`
        // cannot see cross-process SpringBoard overlays (e.g. TCC alerts), whereas `_XCT_requestElementAtPoint:`
        // (~4ms) accurately reports cross-process and cross-UIWindow occluders while allowing same-window hits.
        let effectivePid = probe.pid > 0 ? probe.pid : targetOwnerPid
        let effectiveWindowCtx = probe.windowContextID > 0 ? probe.windowContextID : targetWindowContextID
        let occluder = fetchOccluder?(resolved.screenPt)
        try evaluateHitTest(
            targetOwnerPid: effectivePid,
            targetWindowContextID: effectiveWindowCtx,
            targetDescription: targetDescription,
            tapPxX: resolved.tapPxX,
            tapPxY: resolved.tapPxY,
            hitTest: occluder,
            fetchWindowLayers: fetchWindowLayers
        )

        return resolved
    }

    /// Evaluates OS hit-test ownership and window Z-order:
    /// - Same-window hits pass with zero extra queries.
    /// - Cross-process hits always reject with `.targetOccluded`.
    /// - Same-process cross-window hits lazily query live window Z-order (`fetchWindowLayers`) and
    ///   allow ONLY when both layers are known and `hitLayer < targetLayer` (AX hit-test penetrated
    ///   an upper overlay window like `UITextEffectsWindow` to a lower window); otherwise fail closed.
    public static func evaluateHitTest(
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        targetDescription: String,
        tapPxX: Int,
        tapPxY: Int,
        hitTest: HitTestObservation?,
        fetchWindowLayers: (() -> [Int64: Int]?)? = nil
    ) throws {
        guard let hit = hitTest, hit.pid > 0 else { return }
        guard let targetPid = targetOwnerPid, targetPid > 0 else { return }
        let targetCtx = targetWindowContextID ?? 0

        var confirmedUpperWindow = false
        if hit.pid == targetPid {
            if hit.windowContextID <= 0 || targetCtx <= 0 || hit.windowContextID == targetCtx {
                return
            }
            if let layers = fetchWindowLayers?(),
               let hitLayer = layers[hit.windowContextID],
               let targetLayer = layers[targetCtx]
            {
                if hitLayer < targetLayer {
                    return
                }
                if hitLayer > targetLayer {
                    confirmedUpperWindow = true
                }
            }
        }
        throw makeOccludedError(
            targetDescription: targetDescription,
            targetOwnerPid: targetPid,
            targetWindowContextID: targetCtx,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            hitTest: hit,
            confirmedUpperWindow: confirmedUpperWindow
        )
    }

    public static func makeOccludedError(
        targetDescription: String,
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        tapPxX: Int,
        tapPxY: Int,
        hitTest: HitTestObservation?,
        confirmedUpperWindow: Bool = false
    ) -> HelperCommandError {
        if let hit = hitTest, hit.pid > 0 {
            if let targetPid = targetOwnerPid, targetPid > 0, hit.pid != targetPid {
                let trimmedBundle = hit.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines)
                if let bundle = trimmedBundle, !bundle.isEmpty {
                    return HelperCommandError(
                        code: .targetOccluded,
                        message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by \(bundle) (pid=\(hit.pid))."
                    )
                }
                return HelperCommandError(
                    code: .targetOccluded,
                    message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by another process (pid=\(hit.pid))."
                )
            }
            let targetCtx = targetWindowContextID ?? 0
            if hit.windowContextID > 0 && targetCtx > 0 && hit.windowContextID != targetCtx {
                let windowPhrase = confirmedUpperWindow ? "an upper window" : "another window"
                return HelperCommandError(
                    code: .targetOccluded,
                    message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by \(windowPhrase) (windowContextID=\(hit.windowContextID), targetWindowContextID=\(targetCtx))."
                )
            }
        }
        return HelperCommandError(
            code: .targetOccluded,
            message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by an overlapping view or overlay."
        )
    }
}
