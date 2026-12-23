import XCTest
@testable import TeaIosCore

final class CompactTreeFormatterTests: XCTestCase {
    private func formatTree(
        windows: [IosWindowSnapshot],
        screenWidthPt: Double,
        screenHeightPt: Double,
        scale: Double,
        rotation: Int?,
        includeInvisible: Bool = false
    ) -> String {
        CompactTreeFormatter.formatWithRefs(
            windows: windows,
            screenWidthPt: screenWidthPt,
            screenHeightPt: screenHeightPt,
            scale: scale,
            rotation: rotation,
            includeInvisible: includeInvisible
        ).tree
    }
    func test3xScreenHeaderAndBoundsScaling() {
        let root = IosUiNode(
            elementType: "Application",
            appId: "com.demo.app",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Continue",
                    identifier: "btn_continue",
                    frame: IosRectPt(x: 20, y: 700, width: 353, height: 50)
                ),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )

        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines[0], "[1179x2556 rotation=0]")
        XCTAssertEqual(lines[1], "[window id=w0_app_1 type=app layer=1 bounds=[0,0][1179,2556] focused]")
        XCTAssertEqual(lines[2], "d0 Application app-id=\"com.demo.app\" [0,0][1179,2556]")
        XCTAssertEqual(
            lines[3],
            "d1 Button text=\"Continue\" id=\"btn_continue\" [60,2100][1119,2250]"
        )
    }

    func testTextFieldPlaceholderSuppressionAndValueMapping() {
        let emptySearch = IosUiNode(
            elementType: "TextField",
            value: "Search",
            placeholderValue: "Search",
            identifier: "search_empty",
            frame: IosRectPt(x: 16, y: 100, width: 361, height: 36)
        )
        let filledSearch = IosUiNode(
            elementType: "TextField",
            value: "hello",
            placeholderValue: "Search",
            identifier: "search_filled",
            frame: IosRectPt(x: 16, y: 150, width: 361, height: 36),
            hasFocus: true
        )
        let passwordField = IosUiNode(
            elementType: "SecureTextField",
            label: "Password",
            value: "secret",
            placeholderValue: "Enter password",
            frame: IosRectPt(x: 16, y: 200, width: 361, height: 36)
        )

        let root = IosUiNode(
            elementType: "Application",
            appId: "com.demo.app",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [emptySearch, filledSearch, passwordField]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)

        XCTAssertTrue(lines[3].contains("hint=\"Search\""))
        XCTAssertFalse(lines[3].contains("text=\"Search\""))
        XCTAssertFalse(lines[3].contains("value=\"Search\""))

        XCTAssertTrue(lines[4].contains("text=\"hello\""))
        XCTAssertTrue(lines[4].contains("hint=\"Search\""))
        XCTAssertTrue(lines[4].contains("focused"))

        XCTAssertTrue(lines[5].contains("text=\"secret\""))
        XCTAssertTrue(lines[5].contains("label=\"Password\""))
        XCTAssertTrue(lines[5].contains("hint=\"Enter password\""))
        XCTAssertTrue(lines[5].contains("password"))
    }

    func testSwitchAndNonInputControlsPreserveValueAndCheckedAndLabel() {
        let onSwitch = IosUiNode(
            elementType: "Switch",
            label: "Wi-Fi",
            value: "1",
            frame: IosRectPt(x: 300, y: 100, width: 51, height: 31)
        )
        let offSwitch = IosUiNode(
            elementType: "Switch",
            label: "Bluetooth",
            value: "0",
            frame: IosRectPt(x: 300, y: 150, width: 51, height: 31)
        )
        let slider = IosUiNode(
            elementType: "Slider",
            label: "Brightness",
            value: "50%",
            frame: IosRectPt(x: 20, y: 210, width: 353, height: 30)
        )
        let buttonWithDistinctTitle = IosUiNode(
            elementType: "Button",
            label: "Close dialog",
            title: "X",
            frame: IosRectPt(x: 340, y: 40, width: 32, height: 32)
        )

        let root = IosUiNode(
            elementType: "Application",
            appId: "com.demo.app",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [onSwitch, offSwitch, slider, buttonWithDistinctTitle]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)

        XCTAssertTrue(lines[3].contains("d1 Switch text=\"Wi-Fi\" value=\"1\" checked"))
        XCTAssertFalse(lines[3].contains("hittable"))
        XCTAssertTrue(lines[4].contains("d1 Switch text=\"Bluetooth\" value=\"0\""))
        XCTAssertFalse(lines[4].contains("checked"))
        XCTAssertTrue(lines[5].contains("d1 Slider text=\"Brightness\" value=\"50%\""))
        XCTAssertTrue(lines[6].contains("d1 Button text=\"X\" label=\"Close dialog\""))
    }

    func testMultiWindowDescendingZOrderAndCrossProcessOffset() {
        let appWindow = IosWindowSnapshot(
            appId: "com.example.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: false,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    IosUiNode(
                        elementType: "StaticText",
                        label: "Behind",
                        frame: IosRectPt(x: 20, y: 100, width: 100, height: 30)
                    ),
                ]
            )
        )
        let alertWindow = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 300, width: 313, height: 200),
            focused: true,
            root: IosUiNode(
                elementType: "Alert",
                label: "Allow Notifications",
                frame: IosRectPt(x: 40, y: 300, width: 313, height: 200),
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "Allow",
                        frame: IosRectPt(x: 200, y: 440, width: 140, height: 44)
                    ),
                ]
            )
        )

        // Intentionally pass appWindow first; formatter must emit layer=100 system window above layer=1 app window.
        let tree = formatTree(
            windows: [appWindow, alertWindow],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)

        XCTAssertEqual(lines[0], "[1179x2556 rotation=0]")
        XCTAssertEqual(lines[1], "[window id=w0_system_100 type=system layer=100 bounds=[120,900][1059,1500] focused]")
        XCTAssertEqual(lines[2], "d0 Alert app-id=\"com.apple.springboard\" text=\"Allow Notifications\" [120,900][1059,1500]")
        XCTAssertEqual(lines[3], "d1 Button text=\"Allow\" [600,1320][1020,1452]")
        XCTAssertEqual(lines[4], "[window id=w0_app_1 type=app layer=1 bounds=[0,0][1179,2556]]")
        XCTAssertEqual(lines[5], "d0 Application app-id=\"com.example.app\" [0,0][1179,2556]")
    }

    func testDirectionalClippingAndOffscreenFolding() {
        let table = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 400),
            children: [
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Visible Row",
                            frame: IosRectPt(x: 16, y: 115, width: 200, height: 30)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 470, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Half Clipped",
                            frame: IosRectPt(x: 16, y: 480, width: 200, height: 40)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 550, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Offscreen A",
                            frame: IosRectPt(x: 16, y: 560, width: 200, height: 30)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 620, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Offscreen B",
                            frame: IosRectPt(x: 16, y: 630, width: 200, height: 30)
                        ),
                    ]
                ),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.list",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [table]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )

        XCTAssertTrue(tree.contains("clipped=bottom [0,940][786,1000]"))
        XCTAssertFalse(tree.contains("... off-screen"))
        XCTAssertFalse(tree.contains("Offscreen A"))
        XCTAssertFalse(tree.contains("Offscreen B"))

        // When includeInvisible is true, off-screen nodes stay explicit with directional offscreen flags.
        let expanded = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: true
        )
        XCTAssertFalse(expanded.contains("... off-screen"))
        XCTAssertTrue(expanded.contains("text=\"Offscreen A\" offscreen=below [0,0][0,0]"), expanded)
        XCTAssertTrue(expanded.contains("text=\"Offscreen B\" offscreen=below [0,0][0,0]"), expanded)
    }

    func testEscapingSpecialCharactersAndFormatMatches() {
        let btn = IosUiNode(
            elementType: "XCUIElementTypeButton",
            label: "Line1\nLine2 \"Quote\"\\Slash\tEnd",
            identifier: "btn_esc",
            frame: IosRectPt(x: 10, y: 20, width: 100, height: 40),
            isEnabled: false,
            isSelected: true
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.esc",
            type: .app,
            layer: 1,
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [btn]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertTrue(tree.contains("d1 Button text=\"Line1\\nLine2 \\\"Quote\\\"\\\\Slash\\tEnd\" id=\"btn_esc\" disabled selected [20,40][220,120]"))
    }

    func testNonFiniteGeometryAndInvisibleNodesAreSafe() {
        let nanNode = IosUiNode(
            elementType: "StaticText",
            label: "NaN Frame",
            frame: IosRectPt(x: .nan, y: 10, width: 100, height: 30)
        )
        let infiniteNode = IosUiNode(
            elementType: "StaticText",
            label: "Infinite Frame",
            frame: IosRectPt(x: -.infinity, y: -.infinity, width: .infinity, height: .infinity)
        )
        let overflowNode = IosUiNode(
            elementType: "StaticText",
            label: "Overflow Frame",
            frame: IosRectPt(x: 1e20, y: 0, width: 100, height: 30)
        )
        let invisibleNode = IosUiNode(
            elementType: "Button",
            label: "Hidden Button",
            frame: IosRectPt(x: 20, y: 100, width: 120, height: 40),
            isVisible: false,
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Hidden Child",
                    frame: IosRectPt(x: 20, y: 100, width: 120, height: 40)
                ),
            ]
        )
        let visibleNode = IosUiNode(
            elementType: "Button",
            label: "Visible Button",
            frame: IosRectPt(x: 20, y: 200, width: 120, height: 40)
        )

        let win = IosWindowSnapshot(
            appId: "com.demo.safe",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [nanNode, infiniteNode, overflowNode, invisibleNode, visibleNode]
            )
        )

        let defaultTree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )

        XCTAssertTrue(defaultTree.contains("text=\"Visible Button\""))
        XCTAssertFalse(defaultTree.contains("Hidden Button"))
        XCTAssertFalse(defaultTree.contains("Hidden Child"))
        XCTAssertFalse(defaultTree.contains("NaN Frame"))
        XCTAssertFalse(defaultTree.contains("Infinite Frame"))
        XCTAssertFalse(defaultTree.contains("Overflow Frame"))

        let withInvisible = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: true
        )
        XCTAssertTrue(withInvisible.contains("text=\"Visible Button\""))
        XCTAssertTrue(withInvisible.contains("Button text=\"Hidden Button\" invisible [60,300][420,420]"), withInvisible)
        XCTAssertTrue(withInvisible.contains("StaticText text=\"Hidden Child\" invisible [60,300][420,420]"), withInvisible)
        XCTAssertTrue(withInvisible.contains("text=\"NaN Frame\" [0,0][0,0]"))
        XCTAssertTrue(withInvisible.contains("text=\"Infinite Frame\" [0,0][0,0]"))
        XCTAssertTrue(withInvisible.contains("text=\"Overflow Frame\" [0,0][0,0]"))

        // Non-finite screen dimensions must not trap
        let degenerateTree = formatTree(
            windows: [],
            screenWidthPt: .nan,
            screenHeightPt: .infinity,
            scale: .infinity,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertEqual(degenerateTree, "[0x0 rotation=0]")
    }

    func testHoistSemanticEmptyFlattensNestedOtherWrappers() {
        let payButton = IosUiNode(
            elementType: "Button",
            label: "Pay Now",
            frame: IosRectPt(x: 20, y: 400, width: 353, height: 48)
        )
        let innerWrapper = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [payButton]
        )
        let midWrapper = IosUiNode(
            elementType: "Group",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [innerWrapper]
        )
        let outerWrapper = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                midWrapper,
                IosUiNode(elementType: "LayoutArea", frame: IosRectPt(x: 0, y: 0, width: 100, height: 100)),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [outerWrapper]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.count, 4, "Expected screen header + window header + Application + hoisted Button only, got:\n\(tree)")
        XCTAssertEqual(lines[1], "[window id=w0_app_1 type=app layer=1 bounds=[0,0][786,1704] focused]")
        XCTAssertEqual(lines[2], "d0 Application app-id=\"com.demo.shop\" [0,0][786,1704]")
        XCTAssertEqual(lines[3], "d1 Button text=\"Pay Now\" [40,800][746,896]")
    }

    func testHoistSemanticEmptyPreservesOtherWithIdentifier() {
        let rnPressable = IosUiNode(
            elementType: "Other",
            identifier: "rn_pay_btn",
            frame: IosRectPt(x: 20, y: 400, width: 353, height: 48),
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Pay $9.99",
                    frame: IosRectPt(x: 40, y: 410, width: 200, height: 28)
                ),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.rn",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [rnPressable]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.count, 5, "Other with non-empty id must be preserved:\n\(tree)")
        XCTAssertEqual(lines[3], "d1 Other id=\"rn_pay_btn\" [40,800][746,896]")
        XCTAssertEqual(lines[4], "d2 StaticText text=\"Pay $9.99\" [80,820][480,876]")
    }

    func testFormatOmitsHittableFlagAndEmitsTruncationFooter() {
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "Save",
                        frame: IosRectPt(x: 20, y: 100, width: 100, height: 44)
                    ),
                ]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertFalse(tree.contains("hittable"), "Tree lines must not emit hittable:\n\(tree)")
        XCTAssertFalse(tree.contains("truncated"), "Tree must not emit truncated footer:\n\(tree)")
    }

    func testFormatOmitsRotationInHeaderWhenUnknown() {
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: []
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: nil,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.first, "[1179x2556]")
    }

    func testDeduplicatesIdenticalBoundsGhostNodesPerWindowAndPreservesDistinctNodes() {
        let sameRect = IosRectPt(x: 20, y: 100, width: 200, height: 44)
        let otherRect = IosRectPt(x: 20, y: 200, width: 200, height: 44)

        let ghostA = IosUiNode(
            elementType: "Button",
            label: "Submit",
            identifier: "btn_submit",
            frame: sameRect
        )
        // Identical ghost duplicate with a real distinct child -> duplicate collapses, child is hoisted.
        let ghostB = IosUiNode(
            elementType: "Button",
            title: "Submit",
            identifier: "btn_submit",
            frame: sameRect,
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Badge 3",
                    frame: IosRectPt(x: 190, y: 104, width: 24, height: 24)
                ),
            ]
        )
        // Distinct-position node with identical text/type/id -> must remain untouched.
        let distinctPos = IosUiNode(
            elementType: "Button",
            label: "Submit",
            identifier: "btn_submit",
            frame: otherRect
        )

        let appWin = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [ghostA, ghostB, distinctPos]
            )
        )

        let tree = formatTree(
            windows: [appWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let submitAtSameRectCount = tree
            .split(separator: "\n")
            .filter { $0.contains("Button text=\"Submit\" id=\"btn_submit\" [40,200][440,288]") }
            .count
        XCTAssertEqual(submitAtSameRectCount, 1, "Ghost duplicate at identical bounds must collapse:\n\(tree)")
        XCTAssertTrue(tree.contains("StaticText text=\"Badge 3\""), "Children of collapsed ghost must be preserved:\n\(tree)")
        XCTAssertTrue(
            tree.contains("Button text=\"Submit\" id=\"btn_submit\" [40,400][440,488]"),
            "Distinct-position node with identical text must be preserved:\n\(tree)"
        )
    }

    func testNormalizeIdentifierStripsBundlePathPrefixAndDeduplicatesNormalizedGhostNodes() {
        // Simulator path -> suffix after .app/
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/Users/alice/Library/Developer/CoreSimulator/Devices/1111/data/Containers/Bundle/Application/2222/DemoApp.app/shop_bag_icon@3x.png"
            ),
            "shop_bag_icon@3x.png"
        )
        // Real device nested subpath after .app/
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/private/var/containers/Bundle/Application/9999-AAAA/MyApp.app/Frameworks/Foo.framework/bar.png"
            ),
            "Frameworks/Foo.framework/bar.png"
        )
        // Multiple .app/ segments -> uses the LAST .app/
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/Users/alice/Outer.app/PlugIns/Inner.app/assets/icon.png"
            ),
            "assets/icon.png"
        )
        // Empty suffix after .app/ under host root -> strips host prefix to bundle basename
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/Users/alice/MyApp.app/"),
            "MyApp.app"
        )
        // Non-.app/ Apple host/sandbox paths (e.g. Simulator tccd alert icon, device sandbox data) -> basename
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/Users/alice/Library/Developer/CoreSimulator/Devices/SIM-UDID-1/data/tmp/com.apple.tccd/kTCCServicePhotos@3x.png"
            ),
            "kTCCServicePhotos@3x.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/private/var/mobile/Containers/Data/Application/UUID-123/tmp/avatar@3x.png"
            ),
            "avatar@3x.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/tmp/com.apple.tccd/icon.png"),
            "icon.png"
        )
        // Relative path, non-host route path, or plain ID -> unchanged
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("relative/MyApp.app/icon.png"),
            "relative/MyApp.app/icon.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/settings/profile"),
            "/settings/profile"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/usr/share/icon.png"),
            "/usr/share/icon.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("btn_submit"),
            "btn_submit"
        )
        XCTAssertNil(CompactTreeFormatter.normalizeIdentifier(nil))
        XCTAssertNil(CompactTreeFormatter.normalizeIdentifier("   "))

        // Formatter emits stripped IDs and GhostNodeKey deduplicates using the normalized identifier.
        let sameRect = IosRectPt(x: 10, y: 20, width: 32, height: 32)
        let imgFullPath = IosUiNode(
            elementType: "Image",
            identifier: "/Users/alice/Library/Developer/CoreSimulator/Devices/ABC/DemoApp.app/shop_bag_icon@3x.png",
            frame: sameRect
        )
        let imgShortId = IosUiNode(
            elementType: "Image",
            identifier: "shop_bag_icon@3x.png",
            frame: sameRect
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [imgFullPath, imgShortId]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertFalse(tree.contains("/Users/alice"), "Host-local path prefix must be stripped:\n\(tree)")
        let iconLines = tree.split(separator: "\n").filter { $0.contains("id=\"shop_bag_icon@3x.png\"") }
        XCTAssertEqual(iconLines.count, 1, "Normalized identical-bounds ghost images must collapse to 1:\n\(tree)")
    }

    func testDeduplicationPreservesMultipleWindowsAndUnlabeledNodes() {
        let fullScreen = IosRectPt(x: 0, y: 0, width: 393, height: 852)
        let scrimRect = IosRectPt(x: 0, y: 0, width: 393, height: 852)
        let baseWindow = IosUiNode(
            elementType: "Window",
            frame: fullScreen,
            uid: "win-1",
            children: [
                IosUiNode(elementType: "Button", frame: scrimRect, uid: "btn-1"),
                IosUiNode(elementType: "StaticText", label: "Home", frame: IosRectPt(x: 10, y: 50, width: 80, height: 30), uid: "home-txt"),
            ]
        )
        let overlayWindow = IosUiNode(
            elementType: "Window",
            frame: fullScreen,
            uid: "win-2",
            children: [
                IosUiNode(elementType: "Button", frame: scrimRect, uid: "btn-2"),
                IosUiNode(elementType: "StaticText", label: "Voice Room", frame: IosRectPt(x: 10, y: 100, width: 120, height: 30), uid: "room-txt"),
            ]
        )
        let appWin = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: fullScreen,
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                label: "Demo",
                frame: fullScreen,
                uid: "app-root",
                children: [baseWindow, overlayWindow]
            )
        )

        let tree = formatTree(
            windows: [appWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        let lines = tree.split(separator: "\n").map(String.init)
        let windowLines = lines.filter { $0.contains(" Window [0,0][1179,2556]") }
        XCTAssertEqual(windowLines.count, 2, "Both full-screen UIWindows must be preserved:\n\(tree)")
        let unlabeledButtons = lines.filter { $0.contains(" Button [0,0][1179,2556]") }
        XCTAssertEqual(unlabeledButtons.count, 2, "Unlabeled same-bounds Buttons without semantic text/label/id/value must not collapse:\n\(tree)")
        // Ensure children of second Window stay nested at depth 2 (under Window), not hoisted to depth 1 under Application.
        XCTAssertTrue(
            lines.contains(where: { $0.hasPrefix("d2 ") && $0.contains("StaticText text=\"Voice Room\"") }),
            "Second UIWindow children must remain nested under their Window:\n\(tree)"
        )
    }

    func testResolveSemanticFieldsSuppressesDuplicateValueGlobally() {
        let win = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    // WKWebView / custom StaticText & Button where value duplicates label
                    IosUiNode(
                        elementType: "StaticText",
                        label: "VIP Upgrade Rewards",
                        value: "VIP Upgrade Rewards",
                        frame: IosRectPt(x: 10, y: 50, width: 200, height: 30)
                    ),
                    IosUiNode(
                        elementType: "Button",
                        label: "Become VIP",
                        value: "Become VIP",
                        frame: IosRectPt(x: 10, y: 100, width: 150, height: 40)
                    ),
                    // Distinct value must still be emitted
                    IosUiNode(
                        elementType: "Button",
                        label: "Next Keyboard",
                        value: "简体拼音",
                        frame: IosRectPt(x: 10, y: 160, width: 150, height: 40)
                    ),
                    // Switch keeps checked AND value="1"
                    IosUiNode(
                        elementType: "Switch",
                        label: "Notifications",
                        value: "1",
                        frame: IosRectPt(x: 10, y: 220, width: 60, height: 32)
                    ),
                ]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertTrue(tree.contains("StaticText text=\"VIP Upgrade Rewards\" ["), "Duplicate value must be omitted:\n\(tree)")
        XCTAssertFalse(tree.contains("value=\"VIP Upgrade Rewards\""), "Redundant value must not be emitted:\n\(tree)")
        XCTAssertTrue(tree.contains("Button text=\"Become VIP\" ["), "Duplicate Button value must be omitted:\n\(tree)")
        XCTAssertFalse(tree.contains("value=\"Become VIP\""), "Redundant Button value must not be emitted:\n\(tree)")
        XCTAssertTrue(tree.contains("Button text=\"Next Keyboard\" value=\"简体拼音\""), "Distinct value must be preserved:\n\(tree)")
        XCTAssertTrue(tree.contains("Switch text=\"Notifications\" value=\"1\" checked"), "Switch value and checked must be preserved:\n\(tree)")
    }

    func testOffscreenSampleCaptionPreservedVerbatimWithoutTruncation() {
        let longCaption = "OffscreenRow-" + String(repeating: "y", count: 70)
        let table = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 400),
            children: [
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Visible Row",
                            frame: IosRectPt(x: 16, y: 115, width: 200, height: 30)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 550, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: longCaption,
                            frame: IosRectPt(x: 16, y: 560, width: 300, height: 30)
                        ),
                    ]
                ),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.list",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [table]
            )
        )

        let defaultTree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertFalse(defaultTree.contains("... off-screen"), "Summary lines must never be emitted:\n\(defaultTree)")
        XCTAssertFalse(defaultTree.contains(longCaption), "Off-screen Cell must be pruned by default:\n\(defaultTree)")

        let invisibleTree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: true
        )
        XCTAssertTrue(invisibleTree.contains("text=\"\(longCaption)\" offscreen=below [0,0][0,0]"), "Off-screen caption must be preserved verbatim under includeInvisible:\n\(invisibleTree)")
        XCTAssertFalse(invisibleTree.contains("…"), "Off-screen caption must not contain truncation ellipsis:\n\(invisibleTree)")
    }

    func testSchemeBPlusPrunesOffscreenCellAndTableLeaksWhilePreservingWebViewOtherAndZeroRectWrappers() {
        // 1. UIKit off-screen Cell whose child has a bogus (0, Table.top) on-screen frame!
        let offscreenCellWithBogusChild = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 920, width: 393, height: 60),
            uid: "uid-offscreen-cell",
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Birthday Reminder Friends",
                    frame: IosRectPt(x: 0, y: 100, width: 393, height: 54), // UIKit bogus (0, Table.top)!
                    uid: "uid-bogus-child"
                ),
            ]
        )
        let onScreenCell = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
            uid: "uid-visible-cell",
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Who Can Comment",
                    frame: IosRectPt(x: 16, y: 112, width: 220, height: 32),
                    uid: "uid-visible-child"
                ),
            ]
        )
        let activeTable = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 700),
            children: [onScreenCell, offscreenCellWithBogusChild]
        )

        // 2. Off-screen horizontal-tab Table whose child leaks an on-screen frame.
        let offscreenHorizontalTabTable = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: -393, y: 100, width: 393, height: 700),
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Adjacent Tab Leak",
                    frame: IosRectPt(x: 20, y: 200, width: 200, height: 40),
                    uid: "uid-tab-leak"
                ),
            ]
        )

        // 3. Scrolled WKWebView root Other wrapper above y=0 hosting visible DOM children (MUST NOT be pruned!).
        let scrolledWebOther = IosUiNode(
            elementType: "Other",
            identifier: "webview_doc",
            frame: IosRectPt(x: 0, y: -1200, width: 393, height: 900),
            children: [
                IosUiNode(
                    elementType: "Link",
                    label: "Hacker News Story",
                    frame: IosRectPt(x: 20, y: 260, width: 300, height: 36),
                    uid: "uid-hn-link"
                ),
            ]
        )

        // 4. 0x0 unclipped container wrapper hosting a visible child (MUST NOT be pruned!).
        let zeroRectWrapper = IosUiNode(
            elementType: "Icon",
            frame: .zero,
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Floating Utility",
                    frame: IosRectPt(x: 320, y: 400, width: 50, height: 50),
                    uid: "uid-zero-child"
                ),
            ]
        )

        let win = IosWindowSnapshot(
            appId: "com.demo.scheme_b_plus",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Window",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [activeTable, offscreenHorizontalTabTable, scrolledWebOther, zeroRectWrapper]
            )
        )

        // Default mode (includeInvisible: false)
        let defaultResult = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertTrue(defaultResult.tree.contains("text=\"Who Can Comment\""))
        XCTAssertTrue(defaultResult.tree.contains("text=\"Hacker News Story\""), "Scrolled WebView Other children must survive:\n\(defaultResult.tree)")
        XCTAssertTrue(defaultResult.tree.contains("text=\"Floating Utility\""), "0x0 wrapper children must survive:\n\(defaultResult.tree)")
        XCTAssertFalse(defaultResult.tree.contains("Birthday Reminder Friends"), "Off-screen Cell bogus child must be pruned:\n\(defaultResult.tree)")
        XCTAssertFalse(defaultResult.tree.contains("Adjacent Tab Leak"), "Off-screen Table child must be pruned:\n\(defaultResult.tree)")
        XCTAssertFalse(defaultResult.tree.contains("... off-screen"))
        XCTAssertFalse(defaultResult.refs.values.contains(where: { $0.uid == "uid-bogus-child" || $0.uid == "uid-tab-leak" }))
        XCTAssertTrue(defaultResult.refs.values.contains(where: { $0.uid == "uid-hn-link" }))
        XCTAssertTrue(defaultResult.refs.values.contains(where: { $0.uid == "uid-zero-child" }))

        // includeInvisible: true mode: retains off-screen subtrees with neutralized [0,0][0,0] bounds, offscreen=<dir>, and ZERO @eN refs!
        let invisibleResult = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: true
        )
        XCTAssertTrue(invisibleResult.tree.contains("d2 Cell offscreen=below [0,0][0,0]"), invisibleResult.tree)
        XCTAssertTrue(invisibleResult.tree.contains("d3 StaticText text=\"Birthday Reminder Friends\" offscreen=below [0,0][0,0]"), invisibleResult.tree)
        XCTAssertTrue(invisibleResult.tree.contains("d1 Table offscreen=left [0,0][0,0]"), invisibleResult.tree)
        XCTAssertTrue(invisibleResult.tree.contains("d2 StaticText text=\"Adjacent Tab Leak\" offscreen=left [0,0][0,0]"), invisibleResult.tree)
        XCTAssertFalse(invisibleResult.refs.values.contains(where: { $0.uid == "uid-offscreen-cell" || $0.uid == "uid-bogus-child" || $0.uid == "uid-tab-leak" }))
        // Visible refs must remain identical in count to default mode.
        XCTAssertEqual(invisibleResult.refs.count, defaultResult.refs.count)
    }

    func testHoistSemanticEmptyPreservesOtherWithInteractiveTraits() {
        let interactiveOther = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 20, y: 300, width: 120, height: 48),
            traits: 1 << 0, // UIAccessibilityTraitButton
            uid: "uid-trait-btn",
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Gift",
                    frame: IosRectPt(x: 30, y: 310, width: 80, height: 24)
                ),
            ]
        )
        let plainOther = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 20, y: 400, width: 120, height: 48),
            traits: 0,
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Plain",
                    frame: IosRectPt(x: 30, y: 410, width: 80, height: 24)
                ),
            ]
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.traits",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [interactiveOther, plainOther]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let giftRef = ShortRefHash.encode(uid: "uid-trait-btn")
        XCTAssertTrue(tree.contains("d1 \(giftRef) Other [40,600][280,696]"), "Interactive Other with Button trait must NOT be hoisted:\n\(tree)")
        XCTAssertTrue(tree.contains("d2 StaticText text=\"Gift\""), "Child of interactive Other must stay nested:\n\(tree)")
        XCTAssertTrue(tree.contains("d1 StaticText text=\"Plain\""), "Plain Other with traits=0 must still be hoisted:\n\(tree)")
    }

    func testAlwaysEmitsWindowHeaderWithStableIdAndFilteredPlaceholdersAllocateZeroRefs() {
        let screenRect = IosRectPt(x: 0, y: 0, width: 402, height: 874)
        let expandedWindow = IosWindowSnapshot(
            id: "w37384442",
            appId: "com.example.demo",
            type: .app,
            layer: 3,
            boundsPt: screenRect,
            focused: true,
            isFiltered: false,
            ownerPid: 900,
            windowContextID: 37_384_442,
            root: IosUiNode(
                elementType: "Window",
                frame: screenRect,
                uid: "uid-voice-win",
                ownerPid: 900,
                windowContextID: 37_384_442,
                isMainWindow: true,
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "Send Gift",
                        frame: IosRectPt(x: 300, y: 780, width: 80, height: 44),
                        uid: "uid-send-gift",
                        ownerPid: 900,
                        windowContextID: 37_384_442
                    ),
                ]
            )
        )
        let filteredWindow = IosWindowSnapshot(
            id: "w3534077207",
            appId: "com.example.demo",
            type: .app,
            layer: 1,
            boundsPt: screenRect,
            focused: false,
            isFiltered: true,
            ownerPid: 900,
            windowContextID: 3_534_077_207,
            root: IosUiNode(
                elementType: "Window",
                frame: screenRect,
                uid: "uid-home-win",
                ownerPid: 900,
                windowContextID: 3_534_077_207,
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "Should Not Appear",
                        frame: IosRectPt(x: 20, y: 780, width: 80, height: 44),
                        uid: "uid-hidden-btn",
                        ownerPid: 900,
                        windowContextID: 3_534_077_207
                    ),
                ]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [filteredWindow, expandedWindow],
            screenWidthPt: 402,
            screenHeightPt: 874,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        let voiceWinRef = ShortRefHash.encode(uid: "uid-voice-win")
        let sendGiftRef = ShortRefHash.encode(uid: "uid-send-gift")
        let homeWinRef = ShortRefHash.encode(uid: "uid-home-win")
        let hiddenBtnRef = ShortRefHash.encode(uid: "uid-hidden-btn")

        let lines = formatted.tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines, [
            "[1206x2622 rotation=0]",
            "[window id=w37384442 type=app layer=3 bounds=[0,0][1206,2622] focused]",
            "d0 \(voiceWinRef) Window app-id=\"com.example.demo\" [0,0][1206,2622]",
            "d1 \(sendGiftRef) Button text=\"Send Gift\" [900,2340][1140,2472]",
            "[window id=w3534077207 type=app layer=1 bounds=[0,0][1206,2622] filtered]",
        ])
        XCTAssertEqual(formatted.refs.count, 2)
        XCTAssertEqual(formatted.refs[voiceWinRef]?.uid, "uid-voice-win")
        XCTAssertEqual(formatted.refs[sendGiftRef]?.uid, "uid-send-gift")
        XCTAssertFalse(formatted.tree.contains("Should Not Appear"))

        // Filtered window above an expanded window must NOT affect the expanded window's refs.
        var filteredTop = expandedWindow
        filteredTop.isFiltered = true
        var expandedBottom = filteredWindow
        expandedBottom.isFiltered = false
        let flipped = CompactTreeFormatter.formatWithRefs(
            windows: [filteredTop, expandedBottom],
            screenWidthPt: 402,
            screenHeightPt: 874,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertTrue(flipped.tree.contains("[window id=w37384442 type=app layer=3 bounds=[0,0][1206,2622] focused filtered]"))
        XCTAssertTrue(flipped.tree.contains("d0 \(homeWinRef) Window app-id=\"com.example.demo\" [0,0][1206,2622]"))
        XCTAssertTrue(flipped.tree.contains("d1 \(hiddenBtnRef) Button text=\"Should Not Appear\""))
        XCTAssertEqual(flipped.refs.count, 2)
        XCTAssertEqual(flipped.refs[homeWinRef]?.uid, "uid-home-win")
    }

    func testWindowIdZeroAndDuplicateCollisionsGetDeterministicUniqueFallbackIds() {
        let rect = IosRectPt(x: 0, y: 0, width: 393, height: 852)
        let dupLow = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: rect,
            windowContextID: 555,
            root: IosUiNode(elementType: "Window", frame: rect)
        )
        let dupHigh = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 3,
            boundsPt: rect,
            windowContextID: 555,
            root: IosUiNode(elementType: "Window", frame: rect)
        )
        let zeroAlertA = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: rect,
            focused: true,
            windowContextID: 0,
            root: IosUiNode(elementType: "Alert", label: "First", frame: rect)
        )
        let zeroAlertB = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: rect,
            focused: true,
            windowContextID: nil,
            root: IosUiNode(elementType: "Alert", label: "Second", frame: rect)
        )

        let tree = formatTree(
            windows: [dupHigh, zeroAlertA, dupLow, zeroAlertB],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        XCTAssertTrue(tree.contains("[window id=w0_system_100 type=system layer=100"), tree)
        XCTAssertTrue(tree.contains("[window id=w0_system_100_2 type=system layer=100"), tree)
        XCTAssertTrue(tree.contains("[window id=w555_2 type=app layer=3"), tree)
        XCTAssertTrue(tree.contains("[window id=w555 type=app layer=1"), tree)
    }

    func testZeroAreaPrunableContainerIsExemptAndPreservesVisibleChild() {
        let screenRect = IosRectPt(x: 0, y: 0, width: 393, height: 852)
        let zeroCell = IosUiNode(
            elementType: "Cell",
            frame: .zero,
            isVisible: true,
            uid: "uid-zero-cell",
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Inside Zero Cell",
                    frame: IosRectPt(x: 20, y: 200, width: 160, height: 30),
                    uid: "uid-zero-cell-child"
                ),
            ]
        )
        let win = IosWindowSnapshot(
            appId: "com.example.demo",
            type: .app,
            layer: 1,
            boundsPt: screenRect,
            focused: true,
            root: IosUiNode(elementType: "Window", frame: screenRect, children: [zeroCell])
        )
        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        )
        let childRef = ShortRefHash.encode(uid: "uid-zero-cell-child")
        XCTAssertNil(formatted.refs[ShortRefHash.encode(uid: "uid-zero-cell")])
        XCTAssertEqual(formatted.refs[childRef]?.uid, "uid-zero-cell-child")
        XCTAssertTrue(formatted.tree.contains("Cell [0,0][0,0]"), formatted.tree)
        XCTAssertTrue(formatted.tree.contains("\(childRef) StaticText text=\"Inside Zero Cell\" [40,400][360,460]"), formatted.tree)
    }

    func testInputTitleFallbackLabelAndInvisibleNodes() {
        let emailRow = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
            children: [
                IosUiNode(
                    elementType: "TextField",
                    label: nil,
                    title: "Email",
                    placeholderValue: "you@example.com",
                    identifier: "tf_primary_email",
                    frame: IosRectPt(x: 16, y: 112, width: 280, height: 36)
                ),
                IosUiNode(
                    elementType: "Button",
                    label: "Clear",
                    identifier: "btn_clear_email",
                    frame: IosRectPt(x: 310, y: 115, width: 60, height: 30)
                ),
            ]
        )
        let dupField = IosUiNode(
            elementType: "TextField",
            label: nil,
            title: "Email",
            identifier: "tf_secondary_email",
            frame: IosRectPt(x: 16, y: 180, width: 280, height: 36)
        )
        let hiddenField = IosUiNode(
            elementType: "TextField",
            label: nil,
            title: "Secret Hidden",
            identifier: "tf_hidden",
            frame: IosRectPt(x: 16, y: 240, width: 280, height: 36),
            isVisible: false
        )
        let nanField = IosUiNode(
            elementType: "TextField",
            label: nil,
            title: "NaN Frame",
            frame: IosRectPt(x: .nan, y: 300, width: 200, height: 36)
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.inputs",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [emailRow, dupField, hiddenField, nanField]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            includeInvisible: false
        ).tree
        XCTAssertTrue(formatted.contains("Email"))
        XCTAssertFalse(formatted.contains("Secret Hidden"))
    }
}
