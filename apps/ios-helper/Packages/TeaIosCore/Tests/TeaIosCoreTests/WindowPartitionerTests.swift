import XCTest
@testable import TeaIosCore

final class WindowPartitionerTests: XCTestCase {
    func testPartitionSpringBoardSplitsKeyboardAlertBannerAndChromeWithOffsetPropagation() {
        let keyboard = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 291),
            children: [
                IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 10, y: 10, width: 30, height: 40)),
            ]
        )
        let keyboardWindow = IosUiNode(
            elementType: "Window",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 291),
            crossProcessWindowOffset: IosPointPt(x: 0, y: 561),
            children: [keyboard]
        )
        let alert = IosUiNode(
            elementType: "Alert",
            label: "Allow Notifications",
            frame: IosRectPt(x: 60, y: 300, width: 273, height: 180)
        )
        let banner = IosUiNode(
            elementType: "Other",
            label: "Messages",
            identifier: "NotificationShortLookView",
            frame: IosRectPt(x: 10, y: 50, width: 373, height: 90),
            children: [
                IosUiNode(elementType: "StaticText", label: "Code 123456", frame: IosRectPt(x: 20, y: 70, width: 200, height: 20)),
            ]
        )
        let statusBar = IosUiNode(
            elementType: "StatusBar",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 54)
        )
        let root = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [keyboardWindow, alert, banner, statusBar]
        )

        let partition = WindowPartitioner.partitionSpringBoardNode(
            root,
            screenWidthPt: 393,
            screenHeightPt: 852,
            rootOffsetPt: IosPointPt(x: 2, y: 3)
        )

        XCTAssertEqual(partition.keyboards.count, 1)
        // Clipped strictly to the 393x852 screen viewport (x=2..393 => w=391, y=564..852 => h=288).
        XCTAssertEqual(partition.keyboards[0].screenFramePt, IosRectPt(x: 2, y: 564, width: 391, height: 288))
        XCTAssertEqual(partition.keyboards[0].node.crossProcessWindowOffset, IosPointPt(x: 2, y: 564))

        XCTAssertEqual(partition.blockingOverlays.count, 1)
        XCTAssertEqual(partition.blockingOverlays[0].node.elementType, "Alert")
        XCTAssertEqual(partition.blockingOverlays[0].screenFramePt, IosRectPt(x: 62, y: 303, width: 273, height: 180))

        XCTAssertEqual(partition.banners.count, 1)
        XCTAssertEqual(WindowPartitioner.extractReadableText(from: partition.banners[0].node), "Messages Code 123456")

        // Empty keyboard Window wrapper must be pruned; StatusBar remains in chromeRoot.
        XCTAssertEqual(partition.chromeRoot?.children.map(\.elementType), ["StatusBar"])
    }

    func testDeduplicateKeyboardsPrefersRicherLeafTreeWhenOverlapping() {
        let sparseKb = ExtractedNode(
            node: IosUiNode(
                elementType: "Keyboard",
                frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
                children: [
                    IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 0, y: 570, width: 30, height: 40)),
                ]
            ),
            screenFramePt: IosRectPt(x: 0, y: 560, width: 393, height: 292)
        )
        let richKb = ExtractedNode(
            node: IosUiNode(
                elementType: "Keyboard",
                frame: IosRectPt(x: 0, y: 562, width: 393, height: 290),
                children: [
                    IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 0, y: 570, width: 30, height: 40)),
                    IosUiNode(elementType: "Key", label: "b", frame: IosRectPt(x: 35, y: 570, width: 30, height: 40)),
                    IosUiNode(elementType: "Button", label: "return", frame: IosRectPt(x: 300, y: 780, width: 80, height: 40)),
                ]
            ),
            screenFramePt: IosRectPt(x: 0, y: 562, width: 393, height: 290)
        )
        let separateAccessory = ExtractedNode(
            node: IosUiNode(
                elementType: "Keyboard",
                frame: IosRectPt(x: 0, y: 480, width: 393, height: 44)
            ),
            screenFramePt: IosRectPt(x: 0, y: 480, width: 393, height: 44)
        )

        let deduped = WindowPartitioner.deduplicateKeyboards([sparseKb, richKb, separateAccessory])
        XCTAssertEqual(deduped.count, 2)
        XCTAssertEqual(deduped[0].node.children.count, 3)
        XCTAssertEqual(deduped[1].screenFramePt, separateAccessory.screenFramePt)
    }

    func testExtractKeyboardsStripsKeyboardsAndPrunesEmptyWindow() {
        let kb = IosUiNode(elementType: "Keyboard", frame: IosRectPt(x: 0, y: 550, width: 393, height: 302))
        let kbWindow = IosUiNode(elementType: "Window", frame: IosRectPt(x: 0, y: 0, width: 393, height: 852), children: [kb])
        let contentWindow = IosUiNode(
            elementType: "Window",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [IosUiNode(elementType: "Button", label: "Submit", frame: IosRectPt(x: 20, y: 200, width: 100, height: 44))]
        )
        let app = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [contentWindow, kbWindow]
        )

        let (cleaned, keyboards) = WindowPartitioner.extractKeyboards(
            from: app,
            screenWidthPt: 393,
            screenHeightPt: 852
        )
        XCTAssertEqual(keyboards.count, 1)
        XCTAssertEqual(cleaned?.children.count, 1)
        XCTAssertEqual(cleaned?.children[0].children.first?.label, "Submit")
    }

    func testExtractKeyboardsIgnoresOffscreenHardwareKeyboardAndFullScreenWrapper() {
        // Case 1: Hardware keyboard attached — Keyboard container is full-screen (or below screen)
        // while all Key descendants lie off-screen below the 402x874 viewport.
        let offscreenKeys = [
            IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 4, y: 880, width: 36, height: 42)),
            IosUiNode(elementType: "Key", label: "w", frame: IosRectPt(x: 44, y: 880, width: 36, height: 42)),
            IosUiNode(elementType: "Button", label: "return", frame: IosRectPt(x: 310, y: 1050, width: 88, height: 42)),
        ]
        let fullScreenHiddenKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
            children: offscreenKeys
        )
        let belowViewportHiddenKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 874, width: 402, height: 291),
            children: offscreenKeys
        )
        let app = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
            children: [
                IosUiNode(
                    elementType: "Window",
                    frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
                    children: [
                        IosUiNode(elementType: "TextField", frame: IosRectPt(x: 20, y: 200, width: 362, height: 44), hasFocus: true),
                    ]
                ),
                IosUiNode(
                    elementType: "Window",
                    frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
                    children: [fullScreenHiddenKb]
                ),
                IosUiNode(
                    elementType: "Window",
                    frame: IosRectPt(x: 0, y: 874, width: 402, height: 291),
                    children: [belowViewportHiddenKb]
                ),
            ]
        )

        let (cleaned, keyboards) = WindowPartitioner.extractKeyboards(
            from: app,
            screenWidthPt: 402,
            screenHeightPt: 874
        )
        XCTAssertTrue(keyboards.isEmpty, "Off-screen hardware keyboard must not be reported as visible IME")
        // Emptied keyboard windows must still be stripped from app window.
        XCTAssertEqual(cleaned?.children.count, 1)
        XCTAssertEqual(cleaned?.children[0].children.first?.elementType, "TextField")

        // Case 2: Visible software keyboard inside a full-screen container — IME bounds must be computed
        // from visible on-screen keys/content, NOT the full-screen container.
        let visibleSoftwareKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
            children: [
                IosUiNode(elementType: "Other", frame: IosRectPt(x: 0, y: 0, width: 402, height: 874)),
                IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 4, y: 580, width: 36, height: 42)),
                IosUiNode(elementType: "Button", label: "return", frame: IosRectPt(x: 310, y: 780, width: 88, height: 42)),
            ]
        )
        let appWithSoftKb = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
            children: [
                IosUiNode(
                    elementType: "Window",
                    frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
                    children: [visibleSoftwareKb]
                ),
            ]
        )
        let (_, softKeyboards) = WindowPartitioner.extractKeyboards(
            from: appWithSoftKb,
            screenWidthPt: 402,
            screenHeightPt: 874
        )
        XCTAssertEqual(softKeyboards.count, 1)
        XCTAssertEqual(softKeyboards[0].screenFramePt, IosRectPt(x: 4, y: 580, width: 394, height: 242))

        // Case 3: SpringBoard also rejects off-screen keyboards.
        let sbWithHiddenKb = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
            children: [belowViewportHiddenKb]
        )
        let sbPartition = WindowPartitioner.partitionSpringBoardNode(
            sbWithHiddenKb,
            screenWidthPt: 402,
            screenHeightPt: 874
        )
        XCTAssertTrue(sbPartition.keyboards.isEmpty)
    }

    func testContainsLockScreenMarkerDetectsCoverSheetAndDateViewAndIgnoresHiddenOrHome() {
        let lockedWithDateView = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Other",
                    identifier: "lockscreen-date-view",
                    frame: IosRectPt(x: 20, y: 80, width: 353, height: 120)
                ),
            ]
        )
        XCTAssertTrue(WindowPartitioner.containsLockScreenMarker(in: lockedWithDateView))

        let lockedWithCoverSheet = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Window",
                    identifier: "CSCoverSheetView",
                    frame: IosRectPt(x: 0, y: 0, width: 393, height: 852)
                ),
            ]
        )
        XCTAssertTrue(WindowPartitioner.containsLockScreenMarker(in: lockedWithCoverSheet))

        let hiddenCoverSheet = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Other",
                    identifier: "lockscreen-date-view",
                    frame: IosRectPt(x: 20, y: 80, width: 353, height: 120),
                    isVisible: false
                ),
            ]
        )
        XCTAssertFalse(WindowPartitioner.containsLockScreenMarker(in: hiddenCoverSheet))

        let unlockedHome = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(elementType: "Icon", label: "Settings", frame: IosRectPt(x: 30, y: 120, width: 60, height: 60)),
            ]
        )
        XCTAssertFalse(WindowPartitioner.containsLockScreenMarker(in: unlockedHome))

        // Zero-frame CoverSheet wrapper whose descendants are all invisible (0x0) must NOT false-positive.
        let collapsedCoverSheet = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Other",
                    identifier: "CSCoverSheetView",
                    frame: .zero,
                    isVisible: true,
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "09:41",
                            frame: .zero,
                            isVisible: false
                        ),
                    ]
                ),
            ]
        )
        XCTAssertFalse(WindowPartitioner.containsLockScreenMarker(in: collapsedCoverSheet))

        // Banner geometry/text rejection: bottom-half, narrow, or empty-text banner nodes are ignored.
        let rejectedBannersRoot = IosUiNode(
            elementType: "Application",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Other",
                    label: "Too low",
                    identifier: "NCNotificationShortLookView",
                    frame: IosRectPt(x: 10, y: 500, width: 373, height: 80)
                ),
                IosUiNode(
                    elementType: "Other",
                    label: "Too narrow",
                    identifier: "NCNotificationShortLookView",
                    frame: IosRectPt(x: 10, y: 50, width: 100, height: 80)
                ),
                IosUiNode(
                    elementType: "Other",
                    identifier: "NCNotificationShortLookView",
                    frame: IosRectPt(x: 10, y: 50, width: 373, height: 80)
                ),
            ]
        )
        let part = WindowPartitioner.partitionSpringBoardNode(
            rejectedBannersRoot,
            screenWidthPt: 393,
            screenHeightPt: 852
        )
        XCTAssertTrue(part.banners.isEmpty)
    }

    func testUtilityHelpersCenterAndUnionRect() {
        let center = WindowPartitioner.clampedCenterPx(of: PixelBounds(left: 10, top: 20, right: 11, bottom: 21))
        XCTAssertEqual(center.0, 10)
        XCTAssertEqual(center.1, 20)

        let union = WindowPartitioner.unionRectPt(
            IosRectPt(x: 10, y: 20, width: 100, height: 50),
            IosRectPt(x: 50, y: 10, width: 100, height: 80)
        )
        XCTAssertEqual(union, IosRectPt(x: 10, y: 10, width: 140, height: 80))
    }
}
