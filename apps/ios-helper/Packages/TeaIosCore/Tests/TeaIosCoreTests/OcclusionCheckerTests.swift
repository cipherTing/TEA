import XCTest
@testable import TeaIosCore

final class OcclusionCheckerTests: XCTestCase {
    private let screenRectPt = IosRectPt(x: 0, y: 0, width: 393, height: 852)

    private func makeAppWindow() -> IosWindowSnapshot {
        IosWindowSnapshot(
            appId: "com.example.app",
            type: .app,
            layer: 1,
            boundsPt: screenRectPt,
            focused: true,
            root: IosUiNode(elementType: "Application", frame: screenRectPt)
        )
    }

    func testImeWindowOccludesAppTargetBelowIt() {
        let appWin = makeAppWindow()
        let imeWin = IosWindowSnapshot(
            appId: "com.example.app",
            type: .ime,
            layer: 50,
            boundsPt: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            focused: false,
            root: IosUiNode(elementType: "Keyboard", frame: IosRectPt(x: 0, y: 560, width: 393, height: 292))
        )

        XCTAssertThrowsError(
            try OcclusionChecker.checkCrossWindowOcclusion(
                targetWindow: appWin,
                targetBoundsPt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
                allWindows: [appWin, imeWin],
                screenWidthPt: 393,
                screenHeightPt: 852,
                scale: 3.0
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("keyboard") ?? false)
        }
    }

    func testClickInsideImeWindowIsAllowed() throws {
        let appWin = makeAppWindow()
        let imeWin = IosWindowSnapshot(
            appId: "com.example.app",
            type: .ime,
            layer: 50,
            boundsPt: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            focused: false,
            root: IosUiNode(elementType: "Keyboard", frame: IosRectPt(x: 0, y: 560, width: 393, height: 292))
        )

        try OcclusionChecker.checkCrossWindowOcclusion(
            targetWindow: imeWin,
            targetBoundsPt: IosRectPt(x: 100, y: 650, width: 40, height: 44),
            allWindows: [appWin, imeWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3.0
        )
    }

    func testFocusedSystemAlertOccludesAppTarget() {
        let appWin = makeAppWindow()
        let alertWin = IosWindowSnapshot(
            appId: "com.apple.ContactsUI.LimitedAccessPromptView",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 240, width: 313, height: 320),
            focused: true,
            root: IosUiNode(elementType: "Alert", frame: IosRectPt(x: 40, y: 240, width: 313, height: 320))
        )

        XCTAssertThrowsError(
            try OcclusionChecker.checkCrossWindowOcclusion(
                targetWindow: appWin,
                targetBoundsPt: IosRectPt(x: 150, y: 350, width: 80, height: 40),
                allWindows: [appWin, alertWin],
                screenWidthPt: 393,
                screenHeightPt: 852,
                scale: 3.0
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
        }
    }

    func testUnfocusedSystemChromeDoesNotBlockAppTarget() throws {
        let appWin = makeAppWindow()
        let chromeWin = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 80,
            boundsPt: screenRectPt,
            focused: false,
            root: IosUiNode(elementType: "StatusBar", frame: IosRectPt(x: 0, y: 0, width: 393, height: 54))
        )

        try OcclusionChecker.checkCrossWindowOcclusion(
            targetWindow: appWin,
            targetBoundsPt: IosRectPt(x: 100, y: 300, width: 80, height: 40),
            allWindows: [appWin, chromeWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3.0
        )
    }

    func testProductionMatchOverloadCoversAppAboveImeAlertOverImeAndOccludedTarget() throws {
        let appWin = makeAppWindow()
        let imeWin = IosWindowSnapshot(
            appId: "com.example.app",
            type: .ime,
            layer: 50,
            boundsPt: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            focused: false,
            root: IosUiNode(elementType: "Keyboard", frame: IosRectPt(x: 0, y: 560, width: 393, height: 292))
        )
        let alertWin = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 240, width: 313, height: 220),
            focused: true,
            root: IosUiNode(elementType: "Alert", frame: IosRectPt(x: 40, y: 240, width: 313, height: 220))
        )
        let unfocusedFullScreenOverlay = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 80,
            boundsPt: screenRectPt,
            focused: false,
            root: IosUiNode(elementType: "Window", frame: screenRectPt)
        )

        // 1. Target in app window ABOVE keyboard (not occluded by IME or unfocused full-screen chrome).
        let topBounds = PixelBounds(left: 150, top: 300, right: 450, bottom: 432)
        let topButtonMatch = MatchedNode(
            node: IosUiNode(elementType: "Button", label: "Top", frame: IosRectPt(x: 50, y: 100, width: 100, height: 44)),
            normalizedType: "Button",
            semanticText: nil,
            semanticLabel: "Top",
            windowIndex: 0,
            windowType: .app,
            windowLayer: 1,
            windowFocused: true,
            appId: "com.example.app",
            boundsPx: topBounds,
            rawBoundsPx: topBounds,
            clipped: false,
            clippedEdges: [],
            offscreenDirection: nil,
            path: [0]
        )
        try OcclusionChecker.checkCrossWindowOcclusion(
            match: topButtonMatch,
            tapPxX: 300,
            tapPxY: 366,
            allWindows: [appWin, imeWin, unfocusedFullScreenOverlay],
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0
        )

        // 2. Target inside layer=100 alert is NOT blocked by lower layer=50 IME.
        let alertBounds = PixelBounds(left: 180, top: 1140, right: 540, bottom: 1272)
        let alertAllowMatch = MatchedNode(
            node: IosUiNode(elementType: "Button", label: "Allow", frame: IosRectPt(x: 60, y: 380, width: 120, height: 44)),
            normalizedType: "Button",
            semanticText: nil,
            semanticLabel: "Allow",
            windowIndex: 2,
            windowType: .system,
            windowLayer: 100,
            windowFocused: true,
            appId: "com.apple.springboard",
            boundsPx: alertBounds,
            rawBoundsPx: alertBounds,
            clipped: false,
            clippedEdges: [],
            offscreenDirection: nil,
            path: [0]
        )
        try OcclusionChecker.checkCrossWindowOcclusion(
            match: alertAllowMatch,
            tapPxX: 360,
            tapPxY: 1206,
            allWindows: [appWin, imeWin, alertWin],
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0
        )

        // 3. Target in app window covered by layer=50 IME fails with .targetOccluded.
        let coveredBounds = PixelBounds(left: 300, top: 1950, right: 600, bottom: 2082)
        let coveredMatch = MatchedNode(
            node: IosUiNode(elementType: "Button", label: "Submit", frame: IosRectPt(x: 100, y: 650, width: 100, height: 44)),
            normalizedType: "Button",
            semanticText: nil,
            semanticLabel: "Submit",
            windowIndex: 0,
            windowType: .app,
            windowLayer: 1,
            windowFocused: true,
            appId: "com.example.app",
            boundsPx: coveredBounds,
            rawBoundsPx: coveredBounds,
            clipped: false,
            clippedEdges: [],
            offscreenDirection: nil,
            path: [0]
        )
        XCTAssertThrowsError(
            try OcclusionChecker.checkCrossWindowOcclusion(
                match: coveredMatch,
                tapPxX: 450,
                tapPxY: 2016,
                allWindows: [appWin, imeWin],
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .targetOccluded)
        }
    }
}
