import XCTest
@testable import TeaIosCore

final class SnapshotPolicyTests: XCTestCase {
    func testIgnoredHelperBundleIdsAndSystemAlertBundleIds() {
        XCTAssertEqual(SnapshotPolicy.wdaErrorDomain, "dev.tea.helper.wda")
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.helper", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.helper.host", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.helper.uitests", ownBundleIds: []))
        // Compatibility filtering for legacy dev.tea.ioshelper.* bundles still installed on device.
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.ioshelper", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.ioshelper.host", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("dev.tea.ioshelper.uitests", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("com.custom.resigned.Runner.xctrunner", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("com.apple.InputUI", ownBundleIds: []))
        XCTAssertTrue(SnapshotPolicy.isIgnoredHelperBundleId("com.acme.myrunner", ownBundleIds: ["com.acme.myrunner"]))
        XCTAssertFalse(SnapshotPolicy.isIgnoredHelperBundleId("com.apple.Preferences", ownBundleIds: ["com.acme.myrunner"]))
        XCTAssertFalse(SnapshotPolicy.isIgnoredHelperBundleId("com.apple.springboard", ownBundleIds: []))

        XCTAssertTrue(SnapshotPolicy.systemAlertBundleIds.contains("com.apple.springboard"))
        XCTAssertTrue(SnapshotPolicy.systemAlertBundleIds.contains("com.apple.ContactsUI.LimitedAccessPromptView"))

        XCTAssertEqual(
            SnapshotPolicy.treeHeaders(activeApp: "com.apple.Preferences"),
            ["X-Tea-Active-App": "com.apple.Preferences"]
        )
        XCTAssertEqual(
            SnapshotPolicy.treeHeaders(activeApp: "  com.example.app\r\n "),
            ["X-Tea-Active-App": "com.example.app"]
        )
        XCTAssertEqual(SnapshotPolicy.treeHeaders(activeApp: "   "), [:])
    }

    func testResolveDisplayMetricsUsesSpringBoardAndNativeBounds() throws {
        // iPhone 17 Pro: SpringBoard reports true 402x874 pt and UIScreen.nativeBounds reports 1206x2622 px.
        let metrics = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: IosSizePt(width: 402, height: 874),
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1206, height: 2622),
            nativeScale: 3.0,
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

    func testResolveDisplayMetricsFallsBackToNativeBoundsWhenSpringBoardAbsent() throws {
        // When SpringBoard frame is unavailable (e.g. busy /ping before first snapshot),
        // nativeBounds / nativeScale must still yield 402x874 @3x (1206x2622).
        let metrics = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: nil,
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1206, height: 2622),
            nativeScale: 3.0,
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
                deviceOrientationRaw: 0
            )
        ) { error in
            let cmdErr = error as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .displayMetricsUnavailable)
        }
    }

    func testResolveDisplayMetricsEdgeCases() throws {
        // Aspect-ratio mismatch between SpringBoard and nativeBounds falls back to nativeScale.
        let aspectMismatch = try SnapshotPolicy.resolveDisplayMetrics(
            springboardSizePt: IosSizePt(width: 400, height: 800),
            cachedBaseline: nil,
            nativeBoundsPx: IosSizePt(width: 1200, height: 1200),
            nativeScale: 3.0,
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
            deviceOrientationRaw: 0
        )
        XCTAssertNil(inferredLandscape.rotation)
        XCTAssertTrue(inferredLandscape.isLandscape)
        XCTAssertEqual(inferredLandscape.widthPt, 874, accuracy: 0.001)
        XCTAssertEqual(inferredLandscape.heightPt, 402, accuracy: 0.001)
    }

    func testClassifySnapshotErrorDistinguishesServerNotFoundTimeoutAndGenericErrors() {
        // Only kAXErrorServerNotFound maps to .appNotReady
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Error getting main window kAXErrorServerNotFound"]
            ),
            .appNotReady
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Outer wrapper", "Underlying kAXErrorServerNotFound (-25204)"]
            ),
            .appNotReady
        )

        // kAXErrorIPCTimeout / IPC timeout / WDA timeout codes map honestly to .timeout (NEVER .appNotReady!)
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Error getting main window kAXErrorIPCTimeout"]
            ),
            .timeout
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["IPC timeout while requesting snapshot"]
            ),
            .timeout
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Timed out capturing accessibility snapshot after 4.0s."]
            ),
            .timeout
        )
        for timeoutCode in [3, 6, 9, 10] {
            XCTAssertEqual(
                SnapshotPolicy.classifySnapshotError(
                    descriptions: ["Bridge error"],
                    domain: SnapshotPolicy.wdaErrorDomain,
                    code: timeoutCode
                ),
                .timeout
            )
        }

        // Generic "Error getting main window" without kAXErrorServerNotFound maps to .internalError (NOT .appNotReady)
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Error getting main window (-25200)"]
            ),
            .internalError
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Unexpected snapshot error"],
                domain: SnapshotPolicy.wdaErrorDomain,
                code: 4
            ),
            .internalError
        )
    }

    func testExtractShortErrorNameAndFormatSemanticMessages() {
        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(
                descriptions: ["Error getting main window kAXErrorIPCTimeout (-25205) UserInfo={...}"],
                domain: "XCTDaemonErrorDomain",
                code: 17
            ),
            "kAXErrorIPCTimeout"
        )
        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(
                descriptions: ["Could not locate an active accessibility element for 'com.demo.app'."],
                domain: SnapshotPolicy.wdaErrorDomain,
                code: 2
            ),
            "ElementNotActive"
        )
        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(
                descriptions: ["Some verbose underlying stack dump"],
                domain: "XCTDaemonErrorDomain",
                code: 99
            ),
            "XCTDaemonErrorDomain#99"
        )

        let appTimeout = SnapshotPolicy.formatSnapshotErrorMessage(
            role: .app,
            bundleId: "com.demo.app",
            kind: .timeout,
            timeoutSec: 4.0,
            errorName: "kAXErrorIPCTimeout"
        )
        XCTAssertTrue(appTimeout.contains("within 4.0s"))
        XCTAssertTrue(appTimeout.contains("main thread may be busy"))
        XCTAssertTrue(appTimeout.hasSuffix("(kAXErrorIPCTimeout)."))

        let sbTimeout = SnapshotPolicy.formatSnapshotErrorMessage(
            role: .springBoard,
            bundleId: "com.apple.springboard",
            kind: .timeout,
            timeoutSec: 2.0,
            errorName: "SpringBoardTimeout"
        )
        XCTAssertTrue(sbTimeout.contains("System overlay (SpringBoard)"))
        XCTAssertTrue(sbTimeout.hasSuffix("(SpringBoardTimeout)."))

        let alertGone = SnapshotPolicy.formatSnapshotErrorMessage(
            role: .externalSystemAlert,
            bundleId: "com.apple.ContactsUI.LimitedAccessPromptView",
            kind: .internalError,
            errorName: "ElementNotActive"
        )
        XCTAssertTrue(alertGone.contains("dismissed or exited"))
        XCTAssertTrue(alertGone.hasSuffix("(ElementNotActive)."))

        // extractShortErrorName(from:) extracts nested kAXError, mapped WDA code, or Domain#Code.
        let nestedAxErr = NSError(
            domain: "OuterDomain",
            code: 1,
            userInfo: [
                NSLocalizedDescriptionKey: "Wrapper failure",
                NSUnderlyingErrorKey: NSError(
                    domain: "XCTDaemonErrorDomain",
                    code: 17,
                    userInfo: [NSLocalizedDescriptionKey: "Failed with kAXErrorIPCTimeout (-25205)"]
                ),
            ]
        )
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: nestedAxErr), "kAXErrorIPCTimeout")

        let wdaBridgeErr = NSError(
            domain: SnapshotPolicy.wdaErrorDomain,
            code: 8,
            userInfo: [NSLocalizedDescriptionKey: "Failed to encode clipboard text as UTF-8."]
        )
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: wdaBridgeErr), "ClipboardEncodeFailed")

        let genericNsErr = NSError(
            domain: "com.facebook.WebDriverAgent",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Cannot take a screenshot within 20000 ms timeout"]
        )
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: genericNsErr), "com.facebook.WebDriverAgent#1")

        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(descriptions: ["Generic XCTest issue"], fallback: "XCTIssue"),
            "XCTIssue"
        )
    }
}
