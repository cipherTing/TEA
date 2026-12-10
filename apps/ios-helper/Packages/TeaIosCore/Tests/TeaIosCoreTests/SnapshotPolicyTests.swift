import XCTest
@testable import TeaIosCore

final class SnapshotPolicyTests: XCTestCase {
    func testSnapshotParametersClampDepthAndChildren() {
        let defaults = SnapshotPolicy.buildSnapshotParameters()
        XCTAssertEqual(defaults["maxDepth"] as? Int, 50)
        XCTAssertEqual(defaults["maxChildren"] as? Int, 2000)
        XCTAssertEqual(defaults["maxArrayCount"] as? Int, 2000)

        let tooHigh = SnapshotPolicy.buildSnapshotParameters(maxDepth: 500, maxChildren: 3500)
        XCTAssertEqual(tooHigh["maxDepth"] as? Int, 62)
        XCTAssertEqual(tooHigh["maxChildren"] as? Int, 3500)
        XCTAssertEqual(tooHigh["maxArrayCount"] as? Int, 3500)

        let tooLow = SnapshotPolicy.buildSnapshotParameters(maxDepth: -5, maxChildren: 0)
        XCTAssertEqual(tooLow["maxDepth"] as? Int, 1)
        XCTAssertEqual(tooLow["maxChildren"] as? Int, 1)
        XCTAssertEqual(tooLow["maxArrayCount"] as? Int, 1)
    }

    func testExtractSceneBundleIds() {
        XCTAssertEqual(
            SnapshotPolicy.extractSceneBundleIds(from: "sceneID:com.apple.Preferences-default"),
            ["com.apple.Preferences"]
        )
        XCTAssertEqual(
            SnapshotPolicy.extractSceneBundleIds(from: "sceneID:com.my-co.demo-app-main-1"),
            ["com.my-co.demo-app-main", "com.my-co.demo-app", "com.my-co.demo", "com.my", "com.my-co.demo-app-main-1"]
        )
        XCTAssertTrue(SnapshotPolicy.extractSceneBundleIds(from: "not-a-scene-id").isEmpty)
        XCTAssertTrue(SnapshotPolicy.extractSceneBundleIds(from: "sceneID:nodots").isEmpty)
    }

    func testIgnoredHelperBundleIdsAndSystemAlertBundleIds() {
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.ioshelper.host", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.ioshelper.uitests", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("com.custom.resigned.Runner.xctrunner", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("com.apple.InputUI", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("com.acme.myrunner", ownBundleIds: ["com.acme.myrunner"]))
        XCTAssertFalse(SnapshotPolicy.isIgnoredHelperBundleId("com.apple.Preferences", ownBundleIds: ["com.acme.myrunner"]))
        XCTAssertFalse(SnapshotPolicy.isIgnoredHelperBundleId("com.apple.springboard", ownBundleIds: []))

        XCTAssertTrue(SnapshotPolicy.systemAlertBundleIds.contains("com.apple.springboard"))
        XCTAssertTrue(SnapshotPolicy.systemAlertBundleIds.contains("com.apple.ContactsUI.LimitedAccessPromptView"))
    }

    func testResolveDisplayMetricsIgnoresCompatibilityRunnerBoundsInFavorOfSpringBoard() throws {
        // iPhone 17 Pro where XCTRunner.app reports 320x480 compatibility bounds,
        // while SpringBoard reports true 402x874 pt and UIScreen.nativeBounds reports 1206x2622 px.
        let metrics = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: IosSizePt(width: 402, height: 874),
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1206, height: 2622),
            nativeScale: 3.0,
            screenBoundsPt: IosSizePt(width: 320, height: 480),
            screenScale: 3.0,
            deviceOrientationRaw: 1
        )
        XCTAssertEqual(metrics.widthPt, 402, accuracy: 0.001)
        XCTAssertEqual(metrics.heightPt, 874, accuracy: 0.001)
        XCTAssertEqual(metrics.scale, 3.0, accuracy: 0.001)
        XCTAssertEqual(metrics.widthPx, 1206)
        XCTAssertEqual(metrics.heightPx, 2622)
        XCTAssertEqual(metrics.rotation, 0)
        XCTAssertFalse(metrics.isLandscape)
    }

    func testResolveDisplayMetricsFallsBackToNativeBoundsInsteadOfCompatibilityBounds() throws {
        // When SpringBoard frame is unavailable (e.g. busy /ping before first snapshot),
        // nativeBounds / nativeScale must still yield 402x874 @3x (1206x2622), never 320x480 (960x1440).
        let metrics = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: nil,
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1206, height: 2622),
            nativeScale: 3.0,
            screenBoundsPt: IosSizePt(width: 320, height: 480),
            screenScale: 3.0,
            deviceOrientationRaw: 1
        )
        XCTAssertEqual(metrics.widthPt, 402, accuracy: 0.001)
        XCTAssertEqual(metrics.heightPt, 874, accuracy: 0.001)
        XCTAssertEqual(metrics.widthPx, 1206)
        XCTAssertEqual(metrics.heightPx, 2622)
        XCTAssertEqual(metrics.scale, 3.0, accuracy: 0.001)
    }

    func testResolveDisplayMetricsHandlesDisplayZoomAndLandscapeAndCachedBaseline() throws {
        // Display Zoom: logical SpringBoard space is 320x693 pt while physical pixels are 1179x2556 px.
        let zoomed = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: IosSizePt(width: 320, height: 693),
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1179, height: 2556),
            nativeScale: 3.0,
            screenBoundsPt: IosSizePt(width: 320, height: 480),
            screenScale: 3.0,
            deviceOrientationRaw: 1
        )
        XCTAssertEqual(zoomed.widthPt, 320, accuracy: 0.001)
        XCTAssertEqual(zoomed.heightPt, 693, accuracy: 0.001)
        // Exact native physical pixels preserved (zero +-1px drift vs GET /screenshot).
        XCTAssertEqual(zoomed.widthPx, 1179)
        XCTAssertEqual(zoomed.heightPx, 2556)
        XCTAssertEqual(zoomed.scale, (1179.0 / 320.0 + 2556.0 / 693.0) / 2.0, accuracy: 0.0001)

        // Landscape orientation rotates portrait baseline and sets rotation = 90.
        let baseline = DisplayBaseline(
            portraitShortPt: 402,
            portraitLongPt: 874,
            scale: 3.0,
            portraitShortPx: 1206,
            portraitLongPx: 2622,
            lastObservedLandscape: true
        )
        let landscape = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: nil,
            cachedBaseline: baseline,
            nativeBoundsPx: IosSizePt(width: 1206, height: 2622),
            nativeScale: 3.0,
            screenBoundsPt: IosSizePt(width: 320, height: 480),
            screenScale: 3.0,
            deviceOrientationRaw: 3
        )
        XCTAssertEqual(landscape.widthPt, 874, accuracy: 0.001)
        XCTAssertEqual(landscape.heightPt, 402, accuracy: 0.001)
        XCTAssertEqual(landscape.widthPx, 2622)
        XCTAssertEqual(landscape.heightPx, 1206)
        XCTAssertEqual(landscape.rotation, 90)
        XCTAssertTrue(landscape.isLandscape)

        // FaceUp (rawValue 5 -> nil rotation) preserves cached lastObservedLandscape.
        let faceUp = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: nil,
            cachedBaseline: baseline,
            nativeBoundsPx: nil,
            nativeScale: nil,
            screenBoundsPt: nil,
            screenScale: nil,
            deviceOrientationRaw: 5
        )
        XCTAssertNil(faceUp.rotation)
        XCTAssertEqual(faceUp.widthPt, 874, accuracy: 0.001)
        XCTAssertEqual(faceUp.heightPt, 402, accuracy: 0.001)
    }

    func testResolveDisplayMetricsThrowsWhenAllSourcesUnavailable() {
        XCTAssertThrowsError(
            try SnapshotPolicy.resolveDisplayMetrics(
                springboardSizePt: nil,
                cachedBaseline: nil,
                nativeBoundsPx: nil,
                nativeScale: nil,
                screenBoundsPt: nil,
                screenScale: nil,
                deviceOrientationRaw: 0
            )
        ) { error in
            let cmdErr = error as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .displayMetricsUnavailable)
        }
    }

    func testResolveDisplayMetricsEdgeFallbacks() throws {
        // Aspect-ratio mismatch between SpringBoard and nativeBounds falls back to nativeScale.
        let aspectMismatch = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: IosSizePt(width: 400, height: 800),
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1200, height: 1200),
            nativeScale: 3.0,
            screenBoundsPt: nil,
            screenScale: 2.0,
            deviceOrientationRaw: 0
        )
        XCTAssertEqual(aspectMismatch.scale, 3.0, accuracy: 0.001)
        XCTAssertEqual(aspectMismatch.widthPx, 1200)
        XCTAssertEqual(aspectMismatch.heightPx, 2400)

        // Unknown orientation with live landscape SpringBoard infers landscape without rotation.
        let inferredLandscape = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: IosSizePt(width: 874, height: 402),
            cachedBaseline: nil,
            nativeBoundsPx: nil,
            nativeScale: 3.0,
            screenBoundsPt: nil,
            screenScale: nil,
            deviceOrientationRaw: 0
        )
        XCTAssertNil(inferredLandscape.rotation)
        XCTAssertTrue(inferredLandscape.isLandscape)
        XCTAssertEqual(inferredLandscape.widthPt, 874, accuracy: 0.001)
        XCTAssertEqual(inferredLandscape.heightPt, 402, accuracy: 0.001)

        // Last-resort screenBoundsPt fallback when SpringBoard and nativeBounds are absent.
        let lastResort = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: nil,
            cachedBaseline: nil,
            nativeBoundsPx: nil,
            nativeScale: nil,
            screenBoundsPt: IosSizePt(width: 390, height: 844),
            screenScale: 3.0,
            deviceOrientationRaw: 1
        )
        XCTAssertEqual(lastResort.widthPx, 1170)
        XCTAssertEqual(lastResort.heightPx, 2532)
    }
}
