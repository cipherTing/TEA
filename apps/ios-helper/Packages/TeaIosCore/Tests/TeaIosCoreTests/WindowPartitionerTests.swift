import XCTest
@testable import TeaIosCore

final class WindowPartitionerTests: XCTestCase {
    private let screenRectPt = IosRectPt(x: 0, y: 0, width: 393, height: 852)

    func testMeasuredEmptyWindowPreservesItsOriginWithoutClippingItsChild() throws {
        let point = IosRectPt(x: 22, y: 150, width: 0, height: 0)
        let icon = IosUiNode(elementType: "Image", frame: IosRectPt(x: 0, y: 110, width: 48, height: 46), uid: "icon")
        let root = IosUiNode(elementType: "Window", frame: point, uid: "window", children: [icon])
        let windows = WindowPartitioner.splitApplicationWindows(
            from: IosUiNode(elementType: "Application", frame: screenRectPt, children: [root]),
            appId: "com.example", screenRectPt: screenRectPt
        )
        var win = try XCTUnwrap(windows.first)
        XCTAssertEqual(win.boundsPt, point)
        func render(_ window: IosWindowSnapshot) -> FormattedTreeResult {
            CompactTreeFormatter.formatWithRefs(
                windows: [window], screenWidthPt: 393, screenHeightPt: 852, scale: 3, rotation: 0
            )
        }
        let tree = render(win)
        XCTAssertTrue(tree.tree.contains("bounds=[66,450][66,450] focused]"), tree.tree)
        XCTAssertTrue(tree.tree.contains("d0 Window app-id=\"com.example\" [66,450][66,450]"))
        XCTAssertEqual(tree.refs.values.map(\.uid), ["icon"])
        XCTAssertTrue(tree.tree.contains("Image [0,330][144,468]"))
        win.isFiltered = true
        XCTAssertTrue(render(win).tree.contains("bounds=[66,450][66,450] focused filtered]"))
        win.isFiltered = false
        win.boundsPt = nil
        XCTAssertFalse(render(win).tree.contains("bounds="))
        XCTAssertEqual(render(win).refs.values.map(\.uid), ["icon"])
        win.boundsPt = IosRectPt(x: .infinity, y: 0, width: 50, height: 40)
        XCTAssertFalse(render(win).tree.contains("bounds="))
        win.boundsPt = IosRectPt(x: 5, y: 6, width: 0, height: 9)
        XCTAssertTrue(render(win).tree.contains("bounds=[15,18][15,45]"))
        win.boundsPt = IosRectPt(x: 500, y: 0, width: 50, height: 40)
        XCTAssertTrue(render(win).tree.contains("bounds=[0,0][0,0]"))
    }

    func testPartitionSpringBoardSplitsAlertAndChrome() {
        let alert = IosUiNode(
            elementType: "Alert",
            label: "Allow Notifications",
            frame: IosRectPt(x: 60, y: 300, width: 273, height: 180)
        )
        let alertWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            children: [alert]
        )
        let statusBar = IosUiNode(
            elementType: "StatusBar",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 54)
        )
        let root = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [alertWindow, statusBar]
        )

        let partition = WindowPartitioner.partitionSpringBoardNode(root)

        XCTAssertEqual(partition.blockingOverlays.count, 1)
        XCTAssertEqual(partition.blockingOverlays[0].node.elementType, "Alert")
        XCTAssertEqual(partition.blockingOverlays[0].screenFramePt, IosRectPt(x: 60, y: 300, width: 273, height: 180))

        // Emptied alert Window wrapper must be pruned; StatusBar remains in chromeRoot.
        XCTAssertEqual(partition.chromeRoot?.children.map { $0.elementType }, ["StatusBar"])

        let banner = IosUiNode(
            elementType: "Other",
            label: "Messages",
            identifier: "NotificationShortLookView",
            frame: IosRectPt(x: 10, y: 50, width: 373, height: 90),
            children: [
                IosUiNode(elementType: "StaticText", label: "Code 123456", frame: IosRectPt(x: 20, y: 70, width: 200, height: 20)),
            ]
        )
        XCTAssertEqual(WindowPartitioner.extractReadableText(from: banner), "Messages Code 123456")
    }

    func testSplitApplicationWindowsOrdersMultiWindowTopToBottomAndPrunesEmptyHudShell() {
        let homeWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-win-home",
            ownerPid: 420,
            windowContextID: 1001,
            isMainWindow: false,
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Join",
                    frame: IosRectPt(x: 20, y: 700, width: 100, height: 44),
                    uid: "uid-home-join",
                    ownerPid: 420,
                    windowContextID: 1001
                ),
            ]
        )
        let emptyHudWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-win-hud",
            ownerPid: 420,
            windowContextID: 1002,
            children: []
        )
        let voiceRoomWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-win-voice",
            ownerPid: 420,
            windowContextID: 1003,
            isMainWindow: true,
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Join",
                    frame: IosRectPt(x: 200, y: 300, width: 120, height: 44),
                    uid: "uid-voice-join",
                    ownerPid: 420,
                    windowContextID: 1003
                ),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 420,
            children: [homeWindow, emptyHudWindow, voiceRoomWindow]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.app",
            ownerPid: 420,
            screenRectPt: screenRectPt,
            hasBlockingAlert: false
        )

        // Empty HUD shell (rawIdx=1) is pruned; 2 real windows keep native Z layers 1 and 3.
        XCTAssertEqual(windows.count, 2)
        XCTAssertEqual(windows[0].id, "w1001")
        XCTAssertEqual(windows[0].layer, 1)
        XCTAssertEqual(windows[0].windowContextID, 1001)
        XCTAssertEqual(windows[0].ownerPid, 420)
        XCTAssertFalse(windows[0].focused)

        XCTAssertEqual(windows[1].id, "w1003")
        XCTAssertEqual(windows[1].layer, 3)
        XCTAssertEqual(windows[1].windowContextID, 1003)
        XCTAssertEqual(windows[1].ownerPid, 420)
        XCTAssertTrue(windows[1].focused)

        // CompactTreeFormatter emits layer=3 (Voice Room) ABOVE layer=1 (Home) with stable IDs.
        let tree = CompactTreeFormatter.formatWithRefs(
            windows: windows,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        ).tree
        let voiceIdx = tree.range(of: "[window id=w1003 type=app layer=3")?.lowerBound
        let homeIdx = tree.range(of: "[window id=w1001 type=app layer=1")?.lowerBound
        XCTAssertNotNil(voiceIdx)
        XCTAssertNotNil(homeIdx)
        XCTAssertLessThan(voiceIdx!, homeIdx!)
        XCTAssertFalse(tree.contains("type=ime"))

        let voiceRef = ShortRefHash.encode(uid: "uid-voice-join")
        let homeRef = ShortRefHash.encode(uid: "uid-home-join")
        XCTAssertTrue(tree[voiceIdx!..<homeIdx!].contains(voiceRef))
        XCTAssertTrue(tree[homeIdx!...].contains(homeRef))
    }

    func testSplitApplicationWindowsEmitsSingleWindowHeaderWithDirectWindowRootAndPrunesOffscreenHardwareKeyboard() {
        let mainWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-main-win",
            ownerPid: 500,
            windowContextID: 2001,
            isMainWindow: true,
            children: [
                IosUiNode(elementType: "TextField", label: "Message", frame: IosRectPt(x: 16, y: 400, width: 361, height: 44), hasFocus: true),
            ]
        )
        let offscreenHardwareKbWindow = IosUiNode(
            elementType: "Window",
            identifier: "UIRemoteKeyboardWindow",
            frame: screenRectPt,
            ownerPid: 500,
            windowContextID: 2002,
            children: [
                IosUiNode(
                    elementType: "Keyboard",
                    frame: screenRectPt,
                    children: [
                        IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 4, y: 880, width: 36, height: 42)),
                        IosUiNode(elementType: "Key", label: "w", frame: IosRectPt(x: 44, y: 880, width: 36, height: 42)),
                    ]
                ),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 500,
            children: [mainWindow, offscreenHardwareKbWindow]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.chat",
            ownerPid: 500,
            screenRectPt: screenRectPt
        )

        // Off-screen hardware keyboard window is pruned -> single window -> always-on [window id=w2001 ...] with direct Window root.
        XCTAssertEqual(windows.count, 1)
        XCTAssertEqual(windows[0].id, "w2001")
        XCTAssertEqual(windows[0].layer, 1)
        XCTAssertEqual(windows[0].windowContextID, 2001)
        XCTAssertEqual(windows[0].root.elementType, "Window")
        let tree = CompactTreeFormatter.formatWithRefs(
            windows: windows,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        ).tree
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines[0], "[1179x2556 rotation=0]")
        XCTAssertEqual(lines[1], "[window id=w2001 type=app layer=1 bounds=[0,0][1179,2556] focused]")
        let expectedWinRef = ShortRefHash.encode(uid: windows[0].root.uid!)
        XCTAssertEqual(lines[2], "d0 \(expectedWinRef) Window app-id=\"com.demo.chat\" [0,0][1179,2556]")
        XCTAssertFalse(tree.contains("d0 Application "))
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: windows, screenWidthPt: 393, screenHeightPt: 852))
    }

    func testVisibleSoftwareKeyboardWindowNeverGetsClippedTopAndReportsKeyboardVisible() {
        let mainWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 600,
            windowContextID: 3001,
            isMainWindow: true,
            children: [
                IosUiNode(elementType: "TextField", label: "Search", frame: IosRectPt(x: 16, y: 120, width: 361, height: 44), hasFocus: true),
            ]
        )
        let remoteKeyboardWindow = IosUiNode(
            elementType: "Window",
            identifier: "UIRemoteKeyboardWindow",
            frame: screenRectPt,
            uid: "uid-kb-win",
            ownerPid: 600,
            windowContextID: 3002,
            isMainWindow: false,
            children: [
                IosUiNode(
                    elementType: "Keyboard",
                    frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
                    children: [
                        IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42), uid: "uid-key-a", ownerPid: 601, windowContextID: 9001),
                        IosUiNode(elementType: "Button", label: "return", frame: IosRectPt(x: 300, y: 780, width: 80, height: 42), uid: "uid-key-ret", ownerPid: 601, windowContextID: 9001),
                    ]
                ),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 600,
            children: [mainWindow, remoteKeyboardWindow]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.chat",
            ownerPid: 600,
            screenRectPt: screenRectPt
        )

        XCTAssertEqual(windows.count, 2)
        XCTAssertEqual(windows[1].boundsPt, screenRectPt)
        XCTAssertTrue(WindowPartitioner.hasVisibleKeyboard(in: windows, screenWidthPt: 393, screenHeightPt: 852))

        let tree = CompactTreeFormatter.formatWithRefs(
            windows: windows,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        ).tree
        // Real full-screen UIRemoteKeyboardWindow frame must NEVER produce artificial clipped=top!
        XCTAssertFalse(tree.contains("clipped=top"), "UIRemoteKeyboardWindow must not be artificially clipped: \(tree)")
        XCTAssertFalse(tree.contains("type=ime"))
        XCTAssertTrue(tree.contains("[window id=w3002 type=app layer=2 bounds=[0,0][1179,2556]]"))
        XCTAssertTrue(tree.contains("[window id=w3001 type=app layer=1 bounds=[0,0][1179,2556] focused]"))
    }

    func testHasVisibleKeyboardMirrorsWdaOnScreenKeyCheck() {
        func wrap(_ node: IosUiNode) -> [IosWindowSnapshot] {
            [IosWindowSnapshot(appId: "com.demo.chat", type: .app, layer: 1, boundsPt: screenRectPt, focused: true, root: node)]
        }
        let offscreenKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 852, width: 393, height: 292),
            children: [
                IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 10, y: 860, width: 36, height: 42)),
            ]
        )
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: wrap(offscreenKb), screenWidthPt: 393, screenHeightPt: 852))

        let blankLabelKeyKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            children: [
                IosUiNode(elementType: "Key", label: "   ", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42)),
            ]
        )
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: wrap(blankLabelKeyKb), screenWidthPt: 393, screenHeightPt: 852))

        let visibleKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            children: [
                IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42)),
            ]
        )
        XCTAssertTrue(WindowPartitioner.hasVisibleKeyboard(in: wrap(visibleKb), screenWidthPt: 393, screenHeightPt: 852))
    }

    func testClampedCenterAndHasMeaningfulContent() {
        let center = PixelBounds(left: 10, top: 20, right: 11, bottom: 21).clampedCenterPx
        XCTAssertEqual(center.0, 10)
        XCTAssertEqual(center.1, 20)

        let emptyShell = IosUiNode(
            elementType: "Application",
            appId: "com.apple.springboard",
            frame: screenRectPt,
            children: [IosUiNode(elementType: "Window", frame: screenRectPt, children: [])]
        )
        XCTAssertFalse(WindowPartitioner.hasMeaningfulContent(in: emptyShell))

        let homeScreen = IosUiNode(
            elementType: "Application",
            appId: "com.apple.springboard",
            frame: screenRectPt,
            children: [
                IosUiNode(
                    elementType: "Window",
                    frame: screenRectPt,
                    children: [
                        IosUiNode(elementType: "Icon", label: "Safari", frame: IosRectPt(x: 20, y: 100, width: 60, height: 60)),
                    ]
                ),
            ]
        )
        XCTAssertTrue(WindowPartitioner.hasMeaningfulContent(in: homeScreen))
    }

    func testSplitApplicationWindowsNeverFabricatesFocusedWhenNoMainWindowReported() {
        let lowerWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 700,
            windowContextID: 4001,
            isMainWindow: false,
            children: [
                IosUiNode(elementType: "StaticText", label: "Home", frame: IosRectPt(x: 20, y: 100, width: 100, height: 30)),
            ]
        )
        let floatingBubble = IosUiNode(
            elementType: "Window",
            frame: IosRectPt(x: 300, y: 600, width: 88, height: 88),
            ownerPid: 700,
            windowContextID: 4002,
            isMainWindow: false,
            children: [
                IosUiNode(elementType: "Image", identifier: "mini_room", frame: IosRectPt(x: 304, y: 604, width: 80, height: 80)),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 700,
            children: [lowerWindow, floatingBubble]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.app",
            ownerPid: 700,
            screenRectPt: screenRectPt,
            hasBlockingAlert: false
        )
        XCTAssertEqual(windows.count, 2)
        XCTAssertFalse(windows[0].focused)
        XCTAssertFalse(windows[1].focused, "Must not fabricate focused=true on top window when OS reported no isMainWindow")

        // When a blocking system alert is present, even a true isMainWindow yields focused=false.
        let mainWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 700,
            windowContextID: 4001,
            isMainWindow: true,
            children: lowerWindow.children
        )
        let alertBlocked = WindowPartitioner.splitApplicationWindows(
            from: IosUiNode(elementType: "Application", frame: screenRectPt, ownerPid: 700, children: [mainWindow, floatingBubble]),
            appId: "com.demo.app",
            ownerPid: 700,
            screenRectPt: screenRectPt,
            hasBlockingAlert: true
        )
        XCTAssertEqual(alertBlocked.count, 2)
        XCTAssertFalse(alertBlocked[0].focused)
        XCTAssertFalse(alertBlocked[1].focused)
    }

    func testApplyWindowFilterAutoExpandsFocusedSystemAlertAndFiltersNonMatchingAndSystemBar() {
        let appMain = IosWindowSnapshot(
            appId: "com.apple.Maps",
            type: .app,
            layer: 1,
            boundsPt: screenRectPt,
            focused: false,
            windowContextID: 1111,
            root: IosUiNode(
                elementType: "Window",
                frame: screenRectPt,
                uid: "uid-maps-win",
                children: [
                    IosUiNode(elementType: "Button", label: "Search", frame: IosRectPt(x: 20, y: 100, width: 100, height: 40), uid: "uid-maps-search"),
                ]
            )
        )
        let appSheet = IosWindowSnapshot(
            appId: "com.apple.Maps",
            type: .app,
            layer: 3,
            boundsPt: screenRectPt,
            focused: false,
            windowContextID: 2222,
            root: IosUiNode(
                elementType: "Window",
                frame: screenRectPt,
                uid: "uid-maps-sheet",
                children: [
                    IosUiNode(elementType: "StaticText", label: "Directions", frame: IosRectPt(x: 20, y: 500, width: 140, height: 30), uid: "uid-maps-dir"),
                ]
            )
        )
        let systemBar = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 80,
            boundsPt: screenRectPt,
            focused: false,
            windowContextID: 8080,
            root: IosUiNode(
                elementType: "StatusBar",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 54),
                uid: "uid-status-bar"
            )
        )
        let tccAlert = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 300, width: 313, height: 200),
            focused: true,
            windowContextID: 9090,
            root: IosUiNode(
                elementType: "Alert",
                label: "Allow Maps to use your location?",
                frame: IosRectPt(x: 40, y: 300, width: 313, height: 200),
                uid: "uid-tcc-alert",
                children: [
                    IosUiNode(elementType: "Button", label: "Allow Once", frame: IosRectPt(x: 60, y: 420, width: 273, height: 44), uid: "uid-allow-once"),
                ]
            )
        )

        // Passing a closed/non-matching window ID ("w999999999"):
        // - Focused system alert MUST auto-expand with actionable @eN refs!
        // - Non-focused system bar and all non-matching app windows MUST emit filtered placeholders with 0 refs!
        let filteredClosed = WindowPartitioner.applyWindowFilter(
            [appMain, appSheet, systemBar, tccAlert],
            filter: ["w999999999"]
        )
        let byId = Dictionary(uniqueKeysWithValues: filteredClosed.compactMap { win in win.id.map { ($0, win) } })
        XCTAssertEqual(byId["w9090"]?.isFiltered, false, "Focused blocking system alert must ALWAYS auto-expand")
        XCTAssertEqual(byId["w8080"]?.isFiltered, true, "Non-focused system chrome must be filtered when not requested")
        XCTAssertEqual(byId["w2222"]?.isFiltered, true)
        XCTAssertEqual(byId["w1111"]?.isFiltered, true)

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: filteredClosed,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertTrue(formatted.tree.contains("[window id=w9090 type=system layer=100 bounds=[120,900][1059,1500] focused]"))
        let alertRef = ShortRefHash.encode(uid: tccAlert.root.uid!)
        let btnRef = ShortRefHash.encode(uid: tccAlert.root.children[0].uid!)
        XCTAssertTrue(formatted.tree.contains("d0 \(alertRef) Alert app-id=\"com.apple.springboard\" text=\"Allow Maps to use your location?\""))
        XCTAssertTrue(formatted.tree.contains("d1 \(btnRef) Button text=\"Allow Once\""))
        XCTAssertTrue(formatted.tree.contains("[window id=w8080 type=system layer=80 bounds=[0,0][1179,2556] filtered]"))
        XCTAssertTrue(formatted.tree.contains("[window id=w2222 type=app layer=3 bounds=[0,0][1179,2556] filtered]"))
        XCTAssertTrue(formatted.tree.contains("[window id=w1111 type=app layer=1 bounds=[0,0][1179,2556] filtered]"))
        XCTAssertEqual(formatted.refs.count, 2, "Only auto-expanded system alert nodes may receive refs")

        XCTAssertFalse(formatted.tree.contains("Directions"))

        // Requesting one specific app window expands that window + focused alert while filtering others.
        let filteredOne = WindowPartitioner.applyWindowFilter(
            [appMain, appSheet, systemBar, tccAlert],
            filter: ["w1111"]
        )
        let byIdOne = Dictionary(uniqueKeysWithValues: filteredOne.compactMap { win in win.id.map { ($0, win) } })
        XCTAssertEqual(byIdOne["w9090"]?.isFiltered, false)
        XCTAssertEqual(byIdOne["w1111"]?.isFiltered, false)
        XCTAssertEqual(byIdOne["w2222"]?.isFiltered, true)
        XCTAssertEqual(byIdOne["w8080"]?.isFiltered, true)
    }

    func testHasShallowVisibleContentAndFilteredKeyboardExclusion() {
        // Real UIKit window at maxDepth=2 only has a structural Other wrapper whose depth-3 children were truncated.
        let liveShallowWin = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            children: [
                IosUiNode(elementType: "Other", frame: screenRectPt, children: []),
            ]
        )
        XCTAssertTrue(WindowPartitioner.hasShallowVisibleContent(in: liveShallowWin, viewport: screenRectPt))

        // Empty HUD window (0 children at depth 2) must be pruned.
        let emptyHud = IosUiNode(elementType: "Window", frame: screenRectPt, children: [])
        XCTAssertFalse(WindowPartitioner.hasShallowVisibleContent(in: emptyHud, viewport: screenRectPt))

        // Off-screen child at depth 2 must be pruned.
        let offscreenWin = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            children: [
                IosUiNode(elementType: "Other", frame: IosRectPt(x: 0, y: 900, width: 393, height: 200), children: []),
            ]
        )
        XCTAssertFalse(WindowPartitioner.hasShallowVisibleContent(in: offscreenWin, viewport: screenRectPt))

        // Full-screen empty Keyboard placeholder (hardware keyboard shell) must be pruned, while bottom software Keyboard is kept.
        let hwKeyboardShell = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            children: [
                IosUiNode(elementType: "Keyboard", frame: screenRectPt, children: []),
            ]
        )
        XCTAssertFalse(WindowPartitioner.hasShallowVisibleContent(in: hwKeyboardShell, viewport: screenRectPt))

        let swKeyboardWin = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            children: [
                IosUiNode(elementType: "Keyboard", frame: IosRectPt(x: 0, y: 560, width: 393, height: 292), children: []),
            ]
        )
        XCTAssertTrue(WindowPartitioner.hasShallowVisibleContent(in: swKeyboardWin, viewport: screenRectPt))

        // Filtered keyboard window must be ignored by hasVisibleKeyboard.
        let filteredKbSnapshot = IosWindowSnapshot(
            id: "w3002",
            appId: "com.demo.chat",
            type: .app,
            layer: 2,
            boundsPt: screenRectPt,
            isFiltered: true,
            windowContextID: 3002,
            root: IosUiNode(
                elementType: "Keyboard",
                frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
                children: [
                    IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42)),
                ]
            )
        )
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: [filteredKbSnapshot], screenWidthPt: 393, screenHeightPt: 852))
    }
}
