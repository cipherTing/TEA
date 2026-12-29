import XCTest
@testable import TeaIosCore

final class OcclusionCheckerTests: XCTestCase {
    private let adviceTokens = ["Dismiss", "Handle", "Unlock", "Scroll", "before tapping"]

    private func assertPureFact(_ message: String?) {
        let text = message ?? ""
        XCTAssertFalse(text.isEmpty)
        for token in adviceTokens {
            XCTAssertFalse(
                text.localizedCaseInsensitiveContains(token),
                "Helper error detail must be pure objective facts (found '\(token)'): \(text)"
            )
        }
    }

    func testResolveTapPointAllowsSameWindowIsVisibleFalseAndRejectsCrossProcessOrCrossWindowOcclusion() throws {
        // Same-window isVisible == false (e.g. transparent enlarged hit-area button over visible icon/label):
        // must NOT false-block with .targetOccluded, and must ignore bogus (0,0) visiblePointPt in favor of geometric center.
        let sameWindowProbe = ElementProbeResult(
            isValid: true,
            isVisible: false,
            visiblePointPt: IosPointPt(x: 0, y: 0),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        var occluderCalled = false
        let allowed = try OcclusionChecker.resolveTapPoint(
            probe: sameWindowProbe,
            targetDescription: "Button text=\"Back\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            fetchOccluder: { _ in
                occluderCalled = true
                return HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")
            }
        )
        XCTAssertTrue(occluderCalled, "fetchOccluder must run to confirm whether occlusion is cross-window/cross-process")
        XCTAssertEqual(allowed.tapPxX, 450, "Must tap geometric center instead of bogus (0,0) visiblePointPt")
        XCTAssertEqual(allowed.tapPxY, 2016)

        // Same-process upper UIWindow (e.g. floating overlay or in-process keyboard window) -> .targetOccluded.
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: sameWindowProbe,
                targetDescription: "Button text=\"Submit\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                fetchOccluder: { _ in
                    HitTestObservation(pid: 100, windowContextID: 1002, bundleId: "com.example.app")
                }
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("windowContextID=1002") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("targetWindowContextID=1001") ?? false)
            assertPureFact(cmdErr?.message)
        }

        // Cross-process SpringBoard alert occludes app target -> reports factual bundle/pid from hitTest.
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: sameWindowProbe,
                targetDescription: "Button text=\"Submit\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                fetchOccluder: { _ in
                    HitTestObservation(pid: 50, windowContextID: 5001, bundleId: "com.apple.springboard")
                }
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.springboard") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("pid=50") ?? false)
            assertPureFact(cmdErr?.message)
        }

        // Indeterminate nil hitTest when isVisible == false fails open instead of false-blocking.
        let allowedNilHit = try OcclusionChecker.resolveTapPoint(
            probe: sameWindowProbe,
            targetDescription: "Button text=\"Back\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            fetchOccluder: { _ in nil }
        )
        XCTAssertEqual(allowedNilHit.tapPxX, 450)
        XCTAssertEqual(allowedNilHit.tapPxY, 2016)
    }

    func testResolveTapPointPrefersVisiblePointAndGuardsCrossProcessEvenWhenInProcessIsVisibleTrue() throws {
        // Partially occluded button whose geometric center (150, 672) is covered, while Apple AX VisiblePoint is (110, 660).
        let probe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 110, y: 660),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        var hitTestedPt: IosPointPt?
        let resolved = try OcclusionChecker.resolveTapPoint(
            probe: probe,
            targetDescription: "Button text=\"Pay\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            fetchOccluder: { pt in
                hitTestedPt = pt
                return HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")
            }
        )
        XCTAssertEqual(hitTestedPt, IosPointPt(x: 110, y: 660), "Must OS hit-test the final resolved tap point")
        XCTAssertEqual(resolved.tapPxX, 330)
        XCTAssertEqual(resolved.tapPxY, 1980)
        XCTAssertEqual(resolved.screenPt, IosPointPt(x: 110, y: 660))
        XCTAssertEqual(resolved.boundsPx, PixelBounds(left: 300, top: 1950, right: 600, bottom: 2082))

        // Cross-process SpringBoard TCC alert over app target where in-process AX still reports isVisible == true:
        // OS-wide hit-test must still catch com.apple.springboard and throw .targetOccluded!
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: probe,
                targetDescription: "Button text=\"Dictate\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                fetchOccluder: { _ in
                    HitTestObservation(pid: 50, windowContextID: 5001, bundleId: "com.apple.springboard")
                }
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.springboard") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("pid=50") ?? false)
            assertPureFact(cmdErr?.message)
        }

        // Out-of-bounds VisiblePoint falls back cleanly to clamped geometric center.
        let fallbackProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: -5, y: 660),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        let fallback = try OcclusionChecker.resolveTapPoint(
            probe: fallbackProbe,
            targetDescription: "Button text=\"Pay\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0
        )
        XCTAssertEqual(fallback.tapPxX, 450)
        XCTAssertEqual(fallback.tapPxY, 2016)

        // In-screen VisiblePoint that falls outside the element's clipped boundsPx also falls back to center.
        let outsideBoundsProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 20, y: 200),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        let outsideFallback = try OcclusionChecker.resolveTapPoint(
            probe: outsideBoundsProbe,
            targetDescription: "Button text=\"Pay\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0
        )
        XCTAssertEqual(outsideFallback.tapPxX, 450)
        XCTAssertEqual(outsideFallback.tapPxY, 2016)
    }

    func testResolveTapPointRejectsInvalidOrOffscreenElementsAsStale() {
        let invalidProbe = ElementProbeResult(
            isValid: false,
            isVisible: nil,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 100, y: 200, width: 100, height: 44)
        )
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: invalidProbe,
                targetDescription: "Button",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }
        let offscreenProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 20, y: 1200, width: 100, height: 44)
        )
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: offscreenProbe,
                targetDescription: "Button",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }
    }

    func testOutOfProcessKeyboardAndUpperWindowFallbackHitTestOcclusion() {
        let inputUiHit = HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.InputUI")
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                targetDescription: "Button text=\"Submit\"",
                tapPxX: 450,
                tapPxY: 2016,
                hitTest: inputUiHit
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.InputUI") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("pid=200") ?? false)
            assertPureFact(cmdErr?.message)
        }

        let upperWindowHit = HitTestObservation(pid: 100, windowContextID: 1002, bundleId: "com.example.app")
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                targetDescription: "Button text=\"Home Tab\"",
                tapPxX: 450,
                tapPxY: 2016,
                hitTest: upperWindowHit
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("windowContextID=1002") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("targetWindowContextID=1001") ?? false)
            assertPureFact(cmdErr?.message)
        }
    }

    func testFallbackHitTestAllowsSameWindowAndFailsOpenWhenIdentityMissing() throws {
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"Profile\"",
            tapPxX: 300,
            tapPxY: 366,
            hitTest: HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")
        )
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"Save\"",
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: nil
        )
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"Save\"",
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: HitTestObservation(pid: 100, windowContextID: 0, bundleId: nil)
        )
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: nil,
            targetWindowContextID: nil,
            targetDescription: "Button text=\"Save\"",
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.springboard")
        )
    }

    func testResolveTapPointAndBoundsTransformRawPortraitProbeInRotatedOrientations() throws {
        // Landscape 90° (app: 852x393 pt @3x = 2556x1179 px; portrait screen: 393x852 pt).
        // App-orientation button at x=600, y=50, w=120, h=44; visible point at (640, 70).
        // Convert to raw portrait coordinates (as returned by Apple AX attributesForElement:):
        //   portraitX = 393 - (50 + 44) = 299, portraitY = 600, portraitW = 44, portraitH = 120
        //   portraitVisiblePt = (393 - 70, 640) = (323, 640)
        let probe90 = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 323, y: 640),
            framePt: IosRectPt(x: 299, y: 600, width: 44, height: 120),
            pid: 100,
            windowContextID: 1001
        )
        let resolved90 = try OcclusionChecker.resolveTapPoint(
            probe: probe90,
            targetDescription: "Button text=\"Next\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 852,
            screenHeightPt: 393,
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 90
        )
        XCTAssertEqual(resolved90.boundsPx, PixelBounds(left: 1800, top: 150, right: 2160, bottom: 282))
        XCTAssertEqual(resolved90.screenPt, IosPointPt(x: 640, y: 70))
        XCTAssertEqual(resolved90.tapPxX, 1920)
        XCTAssertEqual(resolved90.tapPxY, 210)
        // Verify PointerGesturePlanner rotates app-orientation screenPt back to the exact raw portrait tap point (no double rotation).
        let plan90 = PointerGesturePlanner.planTap(
            atScreenPt: resolved90.screenPt,
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 90
        )
        XCTAssertEqual(plan90.startPt.x, 323, accuracy: 0.001)
        XCTAssertEqual(plan90.startPt.y, 640, accuracy: 0.001)

        // Landscape 270° (app: 852x393 pt @3x): app rect (x=600, y=50, w=120, h=44), vp=(640, 70)
        //   portraitX = 50, portraitY = 852 - (600 + 120) = 132, portraitW = 44, portraitH = 120
        //   portraitVisiblePt = (70, 852 - 640) = (70, 212)
        let probe270 = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 70, y: 212),
            framePt: IosRectPt(x: 50, y: 132, width: 44, height: 120),
            pid: 100,
            windowContextID: 1001
        )
        let resolved270 = try OcclusionChecker.resolveTapPoint(
            probe: probe270,
            targetDescription: "Button text=\"Next\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 852,
            screenHeightPt: 393,
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 270
        )
        XCTAssertEqual(resolved270.boundsPx, PixelBounds(left: 1800, top: 150, right: 2160, bottom: 282))
        XCTAssertEqual(resolved270.screenPt, IosPointPt(x: 640, y: 70))
        let plan270 = PointerGesturePlanner.planTap(
            atScreenPt: resolved270.screenPt,
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 270
        )
        XCTAssertEqual(plan270.startPt.x, 70, accuracy: 0.001)
        XCTAssertEqual(plan270.startPt.y, 212, accuracy: 0.001)

        // Portrait upside-down 180° (app: 393x852 pt): round-trip point & rect
        let pt180 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 200),
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 180
        )
        let back180 = OrientationGeometry.fromSpringboardPortraitPt(
            portraitPt: pt180,
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 180
        )
        XCTAssertEqual(back180.x, 100, accuracy: 0.001)
        XCTAssertEqual(back180.y, 200, accuracy: 0.001)
    }

    func testResolveTapPointWithExplicitPixelOffsetSkipsVisiblePointValidatesBoundsAndChecksOcclusion() throws {
        // Button at [300,2400][600,2460] px (100,800,100x20 pt @3x) on 1179x2556 px (393x852 pt).
        // Default center is (450, 2430) px. Probe reports a different VisiblePoint (110, 805) pt = (330, 2415) px.
        let probe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 110, y: 805),
            framePt: IosRectPt(x: 100, y: 800, width: 100, height: 20),
            pid: 100,
            windowContextID: 1001
        )

        // 1. Explicit non-zero offset (0, -70) lands at (450, 2360) px (outside element box, inside screen)
        //    and MUST NOT be overridden by VisiblePoint (330, 2415).
        var observedHitPt: IosPointPt?
        let shifted = try OcclusionChecker.resolveTapPoint(
            probe: probe,
            targetDescription: "StaticText text=\"唱歌\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            offsetPxX: 0,
            offsetPxY: -70,
            fetchOccluder: { pt in
                observedHitPt = pt
                return HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.demo.app")
            }
        )
        XCTAssertEqual(shifted.tapPxX, 450)
        XCTAssertEqual(shifted.tapPxY, 2360)
        XCTAssertEqual(observedHitPt?.x ?? -1, 450.0 / 3.0, accuracy: 0.01)
        XCTAssertEqual(observedHitPt?.y ?? -1, 2360.0 / 3.0, accuracy: 0.01)

        // 2. Explicit offset that lands on an occluding cross-process overlay still throws .targetOccluded.
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: probe,
                targetDescription: "StaticText text=\"唱歌\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                offsetPxX: 0,
                offsetPxY: -70,
                fetchOccluder: { _ in
                    HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.springboard")
                }
            )
        ) { error in
            let cmd = error as? HelperCommandError
            XCTAssertEqual(cmd?.code, .targetOccluded)
            XCTAssertTrue(cmd?.message.contains("(450,2360)") == true)
        }

        // 3. Explicit offset outside screen bounds throws .invalidArgument (never clamped).
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: probe,
                targetDescription: "StaticText text=\"唱歌\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                offsetPxX: 0,
                offsetPxY: 500
            )
        ) { error in
            let cmd = error as? HelperCommandError
            XCTAssertEqual(cmd?.code, .invalidArgument)
            XCTAssertTrue(cmd?.message.contains("outside 1179x2556") == true)
        }

        // 4. Negative fractional offset pushing below 0 throws .invalidArgument.
        XCTAssertThrowsError(
            try OcclusionChecker.applyPixelOffset(
                centerPxX: 0,
                centerPxY: 100,
                offsetPxX: -0.3,
                offsetPxY: 0,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0
            )
        ) { error in
            let cmd = error as? HelperCommandError
            XCTAssertEqual(cmd?.code, .invalidArgument)
            XCTAssertTrue(cmd?.message.contains("(-1,") == true)
        }

        // 5. Upper-edge rounding overflow (1178 + 0.6 -> rounded 1179 == screenWidthPx) throws .invalidArgument.
        XCTAssertThrowsError(
            try OcclusionChecker.applyPixelOffset(
                centerPxX: 1178,
                centerPxY: 100,
                offsetPxX: 0.6,
                offsetPxY: 0,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0
            )
        ) { error in
            let cmd = error as? HelperCommandError
            XCTAssertEqual(cmd?.code, .invalidArgument)
        }

        // 6. Numeric range overflow and non-finite offsets throw .invalidArgument.
        for (ox, oy) in [(1e20, 0.0), (Double.nan, 0.0), (0.0, Double.infinity)] {
            XCTAssertThrowsError(
                try OcclusionChecker.applyPixelOffset(
                    centerPxX: 500,
                    centerPxY: 500,
                    offsetPxX: ox,
                    offsetPxY: oy,
                    screenWidthPx: 1179,
                    screenHeightPx: 2556,
                    scale: 3.0
                )
            ) { error in
                XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
            }
        }
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: probe,
                targetDescription: "StaticText text=\"唱歌\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                offsetPxX: Double.nan,
                offsetPxY: 0
            )
        ) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
        }

        // 7. Unavailable display dimensions throw .displayMetricsUnavailable (matching PointerGesturePlanner).
        for (sw, sh, sc) in [(0, 2556, 3.0), (1179, 0, 3.0), (1179, 2556, 0.0)] {
            XCTAssertThrowsError(
                try OcclusionChecker.applyPixelOffset(
                    centerPxX: 100,
                    centerPxY: 100,
                    offsetPxX: 10,
                    offsetPxY: 0,
                    screenWidthPx: sw,
                    screenHeightPx: sh,
                    scale: sc
                )
            ) { error in
                XCTAssertEqual((error as? HelperCommandError)?.code, .displayMetricsUnavailable)
            }
        }

        // 8. Explicit zero offset (0, 0) preserves Apple's visiblePointPt preference.
        let zeroOffsetResolved = try OcclusionChecker.resolveTapPoint(
            probe: probe,
            targetDescription: "StaticText text=\"唱歌\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            offsetPxX: 0,
            offsetPxY: 0
        )
        XCTAssertEqual(zeroOffsetResolved.tapPxX, 330)
        XCTAssertEqual(zeroOffsetResolved.tapPxY, 2415)

        // 9. Explicit offset under rotated landscape (rotation: 90) applies pixel offset in landscape display space.
        let landscapeProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 100, y: 200, width: 60, height: 80),
            pid: 100,
            windowContextID: 1001
        )
        let landscapeResolved = try OcclusionChecker.resolveTapPoint(
            probe: landscapeProbe,
            targetDescription: "Button",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 852,
            screenHeightPt: 393,
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 90,
            offsetPxX: 30,
            offsetPxY: -60
        )
        // Portrait frame (100,200,60,80) under rotation=90 -> landscape bounds x=[200..280] (center 240pt=720px), y=[233..293] (center 263pt=789px)
        XCTAssertEqual(landscapeResolved.tapPxX, 750)
        XCTAssertEqual(landscapeResolved.tapPxY, 729)
    }

    func testSameProcessCrossWindowOcclusionRespectsLiveWindowZOrderAndFailsClosedWhenUnknown() throws {
        // Upper in-process window (e.g. UITextEffectsWindow MenuItem "Paste" at layer=2) whose OS hit-test
        // penetrates to the underlying main app window (layer=1): must be ALLOWED via lazy layer lookup.
        let menuItemProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 94, y: 142),
            framePt: IosRectPt(x: 70, y: 125, width: 60, height: 34),
            pid: 100,
            windowContextID: 2002
        )
        var layerQueryCount = 0
        let allowed = try OcclusionChecker.resolveTapPoint(
            probe: menuItemProbe,
            targetDescription: "MenuItem text=\"Paste\"",
            targetOwnerPid: 100,
            targetWindowContextID: 2002,
            screenWidthPt: 402,
            screenHeightPt: 874,
            screenWidthPx: 1206,
            screenHeightPx: 2622,
            scale: 3.0,
            fetchOccluder: { _ in
                HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")
            },
            fetchWindowLayers: {
                layerQueryCount += 1
                return [1001: 1, 2002: 2]
            }
        )
        XCTAssertEqual(layerQueryCount, 1)
        XCTAssertEqual(allowed.tapPxX, 282)
        XCTAssertEqual(allowed.tapPxY, 426)

        // Confirmed upper in-process window (hitLayer=2 > targetLayer=1) -> REJECTED with factual "an upper window".
        let mainWindowProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 150, y: 672),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: mainWindowProbe,
                targetDescription: "Button text=\"Submit\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 402,
                screenHeightPt: 874,
                screenWidthPx: 1206,
                screenHeightPx: 2622,
                scale: 3.0,
                fetchOccluder: { _ in
                    HitTestObservation(pid: 100, windowContextID: 2002, bundleId: "com.example.app")
                },
                fetchWindowLayers: { [1001: 1, 2002: 2] }
            )
        ) { err in
            let cmd = err as? HelperCommandError
            XCTAssertEqual(cmd?.code, .targetOccluded)
            XCTAssertTrue(cmd?.message.contains("by an upper window") == true, cmd?.message ?? "")
            XCTAssertTrue(cmd?.message.contains("windowContextID=2002") == true)
            XCTAssertTrue(cmd?.message.contains("targetWindowContextID=1001") == true)
            assertPureFact(cmd?.message)
        }

        // Unconfirmed layer order (nil map, missing hit window, missing target window, or equal layer) ->
        // fail closed with honest "another window" (never fabricating "an upper window").
        let unconfirmedMaps: [[Int64: Int]?] = [
            nil,
            [1001: 1],
            [2002: 2],
            [1001: 2, 2002: 2],
        ]
        for layerMap in unconfirmedMaps {
            XCTAssertThrowsError(
                try OcclusionChecker.evaluateHitTest(
                    targetOwnerPid: 100,
                    targetWindowContextID: 2002,
                    targetDescription: "MenuItem text=\"Paste\"",
                    tapPxX: 282,
                    tapPxY: 426,
                    hitTest: HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app"),
                    fetchWindowLayers: { layerMap }
                )
            ) { err in
                let cmd = err as? HelperCommandError
                XCTAssertEqual(cmd?.code, .targetOccluded)
                XCTAssertTrue(cmd?.message.contains("by another window") == true, cmd?.message ?? "")
                XCTAssertFalse(cmd?.message.contains("an upper window") == true, cmd?.message ?? "")
                assertPureFact(cmd?.message)
            }
        }

        // Fast-path zero-overhead invariant: same-window and cross-process hits MUST NEVER invoke fetchWindowLayers.
        var fastPathQueries = 0
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"OK\"",
            tapPxX: 300,
            tapPxY: 400,
            hitTest: HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app"),
            fetchWindowLayers: {
                fastPathQueries += 1
                return [1001: 1]
            }
        )
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(
                targetOwnerPid: 100,
                targetWindowContextID: 2002,
                targetDescription: "MenuItem text=\"Paste\"",
                tapPxX: 282,
                tapPxY: 426,
                hitTest: HitTestObservation(pid: 50, windowContextID: 5001, bundleId: "com.apple.springboard"),
                fetchWindowLayers: {
                    fastPathQueries += 1
                    return [5001: 0, 2002: 2]
                }
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .targetOccluded)
        }
        XCTAssertEqual(fastPathQueries, 0, "fetchWindowLayers must not run on same-window or cross-process paths")
    }
}
