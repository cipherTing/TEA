import XCTest
@testable import TeaIosCore

final class ElementRefRegistryTests: XCTestCase {
    func testFormatWithRefsEmitsComponentBoundShortHashesAndRemainsInvariantAcrossBannerInsertion() {
        let alertRef = ShortRefHash.encode(uid: "uid-alert")
        let okRef = ShortRefHash.encode(uid: "uid-ok")
        let diamondsRef = ShortRefHash.encode(uid: "uid-diamonds")

        let alertWindow = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 300, width: 313, height: 180),
            focused: true,
            ownerPid: 50,
            windowContextID: 5001,
            root: IosUiNode(
                elementType: "Alert",
                label: "Confirm",
                frame: IosRectPt(x: 40, y: 300, width: 313, height: 180),
                uid: "uid-alert",
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "OK",
                        frame: IosRectPt(x: 180, y: 420, width: 120, height: 44),
                        uid: "uid-ok"
                    ),
                ]
            )
        )

        let appWindow = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: false,
            ownerPid: 700,
            windowContextID: 7001,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                uid: nil,
                children: [
                    IosUiNode(
                        elementType: "Link",
                        label: "Diamonds",
                        identifier: "/Users/dev/DerivedData/Shop.app/diamond_icon@3x.png",
                        frame: IosRectPt(x: 266, y: 105, width: 71, height: 20),
                        uid: "uid-diamonds"
                    ),
                    IosUiNode(
                        elementType: "Button",
                        label: "No UID",
                        frame: IosRectPt(x: 20, y: 200, width: 100, height: 40),
                        uid: "   "
                    ),
                    IosUiNode(
                        elementType: "Button",
                        label: "Offscreen UID",
                        frame: IosRectPt(x: 20, y: 1200, width: 100, height: 40),
                        uid: "uid-offscreen"
                    ),
                ]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [appWindow, alertWindow],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )

        XCTAssertTrue(formatted.tree.contains("d0 \(alertRef) Alert app-id=\"com.apple.springboard\" text=\"Confirm\""))
        XCTAssertTrue(formatted.tree.contains("d1 \(okRef) Button text=\"OK\""))
        XCTAssertTrue(formatted.tree.contains("d1 \(diamondsRef) Link text=\"Diamonds\" id=\"diamond_icon@3x.png\" [798,315][1011,375]"))
        XCTAssertTrue(formatted.tree.contains("d1 Button text=\"No UID\" [60,600][360,720]"))

        XCTAssertEqual(formatted.refs.count, 3)
        XCTAssertEqual(formatted.refs[alertRef]?.uid, "uid-alert")
        XCTAssertEqual(formatted.refs[alertRef]?.ownerPid, 50)
        XCTAssertEqual(formatted.refs[alertRef]?.windowContextID, 5001)
        XCTAssertEqual(formatted.refs[okRef]?.uid, "uid-ok")
        XCTAssertEqual(formatted.refs[diamondsRef]?.uid, "uid-diamonds")
        XCTAssertEqual(formatted.refs[diamondsRef]?.normalizedType, "Link")
        XCTAssertEqual(formatted.refs[diamondsRef]?.text, "Diamonds")
        XCTAssertEqual(formatted.refs[diamondsRef]?.identifier, "diamond_icon@3x.png")
        XCTAssertEqual(formatted.refs[diamondsRef]?.ownerPid, 700)
        XCTAssertEqual(formatted.refs[diamondsRef]?.windowContextID, 7001)
        XCTAssertEqual(formatted.refs[diamondsRef]?.appId, "com.demo.shop")

        // Removing alertWindow above appWindow MUST keep diamondsRef identical (zero position drift!).
        let withInvisible = CompactTreeFormatter.formatWithRefs(
            windows: [appWindow],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: true
        )
        XCTAssertEqual(withInvisible.refs.count, 1)
        XCTAssertEqual(withInvisible.refs[diamondsRef]?.uid, "uid-diamonds")
        XCTAssertTrue(withInvisible.tree.contains("d1 Button text=\"Offscreen UID\" offscreen=below [0,0][0,0]"), withInvisible.tree)
    }

    func testRefFormatValidationStrictness() {
        for valid in ["@000000", "@7k2mpq", "@a1b2c3d", "@z9y8x7w6"] {
            XCTAssertTrue(ElementRefRegistry.isValidRefFormat(valid), "Expected valid ref: \(valid)")
        }
        for invalid in ["", "@", "@e1", "@a1b2c", "@123456789", "@7K2mpq", "7k2mpq", " @7k2mpq", "@7k2mpq ", "@7k2_pq", "@7k2m-q"] {
            XCTAssertFalse(ElementRefRegistry.isValidRefFormat(invalid), "Expected invalid ref: \(invalid)")
        }
    }

    func testLruUpsertRetainsOtherWindowsAndEvictsOldestDeterministically() throws {
        let registry = ElementRefRegistry(capacity: 16)
        var firstBatch: [String: RefEntry] = [:]
        for i in 0..<12 {
            let uid = "uid-win1-\(i)"
            let ref = ShortRefHash.encode(uid: uid)
            firstBatch[ref] = RefEntry(ref: ref, uid: uid, normalizedType: "Button", text: "B\(i)")
        }
        let evicted1 = registry.upsert(firstBatch, includeSystem: false)
        XCTAssertTrue(evicted1.isEmpty)
        XCTAssertEqual(registry.count, 12)

        // Upserting a filtered 2nd window MUST NOT wipe win1 refs when under capacity.
        let win2Uid = "uid-win2-0"
        let win2Ref = ShortRefHash.encode(uid: win2Uid)
        let evicted2 = registry.upsert([win2Ref: RefEntry(ref: win2Ref, uid: win2Uid, normalizedType: "Button", text: "W2")])
        XCTAssertTrue(evicted2.isEmpty)
        XCTAssertEqual(registry.count, 13)
        XCTAssertNotNil(registry.entry(for: ShortRefHash.encode(uid: "uid-win1-0")))
        XCTAssertNotNil(registry.entry(for: win2Ref))

        // Overflow capacity (16) -> evicts oldest entries cleanly.
        var thirdBatch: [String: RefEntry] = [:]
        for i in 0..<10 {
            let uid = "uid-win3-\(i)"
            let ref = ShortRefHash.encode(uid: uid)
            thirdBatch[ref] = RefEntry(ref: ref, uid: uid, normalizedType: "Button", text: "C\(i)")
        }
        let evicted3 = registry.upsert(thirdBatch)
        XCTAssertEqual(evicted3.count, 7)
        XCTAssertEqual(registry.count, 16)
    }

    func testRequireEntryRefreshesRecencyButInspectionDoesNot() throws {
        let registry = ElementRefRegistry(capacity: 16)
        func entry(_ i: Int) -> RefEntry {
            RefEntry(ref: String(format: "@%06d", i), uid: "uid-\(i)", normalizedType: "Button")
        }
        for i in 0..<registry.capacity {
            registry.upsert([entry(i).ref: entry(i)])
        }
        XCTAssertEqual(try registry.requireEntry(for: entry(0).ref), entry(0))
        XCTAssertEqual(registry.entry(for: entry(1).ref), entry(1))

        let next = entry(registry.capacity)
        XCTAssertEqual(registry.upsert([next.ref: next]), [entry(1).uid])
        XCTAssertEqual(registry.count, registry.capacity)
        XCTAssertNil(registry.entry(for: entry(1).ref))
        XCTAssertNil(registry.existingUidToRef[entry(1).uid])
        XCTAssertEqual(registry.entry(for: entry(0).ref), entry(0))
        XCTAssertEqual(registry.entry(for: next.ref), next)
    }

    func testDeterministicCollisionExtensionIsIndependentOfOrder() {
        let uidA = "uid-alpha"
        let baseRef = ShortRefHash.encode(uid: uidA)
        let assigned = ShortRefHash.assignRefs(
            for: [uidA],
            existingUidToRef: [:],
            occupiedRefToUid: [baseRef: "uid-other-occupant"]
        )
        let resolved = assigned[uidA]!
        XCTAssertNotEqual(resolved, baseRef)
        XCTAssertEqual(resolved.count, 8) // "@" + 7 base36 chars
        XCTAssertTrue(ElementRefRegistry.isValidRefFormat(resolved))
    }

    func testRequireEntryAndLiveProbeResolution() throws {
        let switchUid = "uid-switch-dark"
        let switchRef = ShortRefHash.encode(uid: switchUid)
        let initialSwitch = IosUiNode(
            elementType: "Switch",
            label: "Dark Mode",
            value: "0",
            identifier: "/Users/alice/App.app/switch_dark.png",
            frame: IosRectPt(x: 300, y: 200, width: 51, height: 31),
            uid: switchUid
        )
        let initialWin = IosWindowSnapshot(
            appId: "com.demo.settings",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            ownerPid: 700,
            windowContextID: 7001,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [initialSwitch]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [initialWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        let registry = ElementRefRegistry()
        registry.replace(with: formatted.refs, includeSystem: true)
        XCTAssertEqual(registry.count, 1)
        XCTAssertTrue(registry.includesSystemWindows)

        let entry = try registry.requireEntry(for: switchRef)
        XCTAssertEqual(entry.uid, switchUid)
        XCTAssertEqual(entry.ownerPid, 700)
        XCTAssertEqual(entry.windowContextID, 7001)
        XCTAssertTrue(entry.summary.contains("Switch"))
        XCTAssertTrue(entry.summary.contains("id=\"switch_dark.png\""))

        // Malformed ref -> .invalidArgument; unknown valid-format ref -> .staleElement.
        XCTAssertThrowsError(try registry.requireEntry(for: "@e1")) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .invalidArgument)
        }
        XCTAssertThrowsError(try registry.requireEntry(for: "@zzzzzz")) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }

        let movedProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 325.5, y: 615.5),
            framePt: IosRectPt(x: 300, y: 600, width: 51, height: 31),
            pid: 700,
            windowContextID: 7001
        )
        let resolved = try OcclusionChecker.resolveTapPoint(
            probe: movedProbe,
            targetDescription: entry.summary,
            targetOwnerPid: entry.ownerPid,
            targetWindowContextID: entry.windowContextID,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3
        )
        XCTAssertEqual(resolved.boundsPx, PixelBounds(left: 900, top: 1800, right: 1053, bottom: 1893))

        // remove(ref:) evicts single stale ref cleanly; clear() wipes all refs.
        XCTAssertNotNil(registry.remove(ref: switchRef))
        XCTAssertThrowsError(try registry.requireEntry(for: switchRef)) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }
        registry.clear()
        XCTAssertEqual(registry.count, 0)
        XCTAssertFalse(registry.includesSystemWindows)
    }

    func testElementActionRequestDecodingAndValidation() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        let clickRef = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@7k2mpq","timeout_ms":200}"#.utf8)
        )
        XCTAssertEqual(clickRef.ref, "@7k2mpq")
        XCTAssertEqual(clickRef.timeout_ms, 200)
        XCTAssertNoThrow(try clickRef.validateTarget())
        XCTAssertEqual(try decoder.decode(ElementActionRequest.self, from: try encoder.encode(clickRef)), clickRef)

        let timedClickRef = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@a1b2c3","duration_ms":800,"timeout_ms":0}"#.utf8)
        )
        XCTAssertEqual(timedClickRef.ref, "@a1b2c3")
        XCTAssertEqual(timedClickRef.duration_ms, 800)
        XCTAssertEqual(timedClickRef.timeout_ms, 0)
        XCTAssertNoThrow(try timedClickRef.validateTarget())
        XCTAssertEqual(try decoder.decode(ElementActionRequest.self, from: try encoder.encode(timedClickRef)), timedClickRef)

        let invalidPayloads = [
            #"{}"#,
            #"{"selector":{"text":"Feed"}}"#,
            #"{"ref":"   "}"#,
            #"{"ref":"@7k2mpq","include_system_ui":true}"#,
            #"{"ref":"@7k2mpq","include_system_ui":false}"#,
            #"{"ref":"@7k2mpq","selector":{"text":"Save"}}"#,
            #"{"ref":"@7k2mpq","selector":{}}"#,
        ]
        for payload in invalidPayloads {
            XCTAssertThrowsError(try decoder.decode(ElementActionRequest.self, from: Data(payload.utf8)).validateTarget(), payload)
        }
    }

    func testResolveTargetRequestDecodingAndResponseEncoding() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        let refReq = try decoder.decode(
            ResolveTargetRequest.self,
            from: Data(#"{"ref":"@7k2mpq"}"#.utf8)
        )
        XCTAssertEqual(refReq.ref, "@7k2mpq")
        try refReq.validateTarget()
        XCTAssertEqual(try decoder.decode(ResolveTargetRequest.self, from: try encoder.encode(refReq)), refReq)

        for invalid in [
            #"{}"#,
            #"{"selector":{"text":"Feed"}}"#,
            #"{"ref":"  "}"#,
            #"{"ref":"@7k2mpq","selector":{"text":"Feed"}}"#,
            #"{"ref":"@7k2mpq","include_system_ui":false}"#,
        ] {
            XCTAssertThrowsError(try decoder.decode(ResolveTargetRequest.self, from: Data(invalid.utf8)).validateTarget(), invalid)
        }

        let cleanResp = ResolveTargetResponse(
            bounds: PixelBounds(left: 0, top: 1047, right: 1206, bottom: 1299),
            detail: "resolved @7k2mpq"
        )
        let cleanJson = String(data: try encoder.encode(cleanResp), encoding: .utf8) ?? ""
        XCTAssertFalse(cleanJson.contains("warning"), "nil warning must be omitted: \(cleanJson)")
        XCTAssertEqual(try decoder.decode(ResolveTargetResponse.self, from: try encoder.encode(cleanResp)), cleanResp)
    }

    func testOffscreenRefRejectsTapWithoutInvalidationWhileInvalidOrRecycledRefsExpire() {
        let entry = RefEntry(ref: "@abc123", uid: "cell", normalizedType: "Button", rawLabel: "Save")
        func probe(valid: Bool = true, label: String = "Save") -> ElementProbeResult {
            ElementProbeResult(
                isValid: valid, isVisible: false, visiblePointPt: nil,
                framePt: .zero, normalizedType: "Button", label: label
            )
        }
        let offscreen = probe()
        XCTAssertNil(entry.invalidationError(for: offscreen))
        XCTAssertThrowsError(try OcclusionChecker.resolveTapPoint(
            probe: offscreen, targetDescription: entry.summary,
            targetOwnerPid: nil, targetWindowContextID: nil,
            screenWidthPt: 393, screenHeightPt: 852,
            screenWidthPx: 1179, screenHeightPx: 2556, scale: 3
        )) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .staleElement)
        }
        XCTAssertEqual(entry.invalidationError(for: probe(valid: false))?.code, .staleElement)
        let recycled = entry.invalidationError(for: probe(label: "Delete"))
        XCTAssertEqual(recycled?.code, .staleElement)
        XCTAssertTrue(recycled?.message.contains("identity changed") == true)
    }

    func testSemanticIdentityMutationGuardEnforcesS1aStrictSymmetryAndEditableExemption() {
        let navTab = RefEntry(
            ref: "@bjnpnp",
            uid: "uid-cell-0",
            normalizedType: "Button",
            text: "Feed",
            rawLabel: "Feed",
            identifier: "home_tab_item"
        )

        // Unchanged identity passes cleanly (including NFC + whitespace normalization).
        XCTAssertFalse(navTab.hasMutatedIdentity(liveType: "Button", liveLabel: "Feed", liveIdentifier: "home_tab_item"))
        XCTAssertFalse(navTab.hasMutatedIdentity(liveType: "XCUIElementTypeButton", liveLabel: "  Feed  ", liveIdentifier: "home_tab_item"))

        let nfcEntry = RefEntry(ref: "@111aaa", uid: "uid-nfc", normalizedType: "StaticText", text: "cafe\u{0301}  item", rawLabel: "cafe\u{0301}  item")
        XCTAssertFalse(nfcEntry.hasMutatedIdentity(liveType: "StaticText", liveLabel: "caf\u{00E9} item", liveIdentifier: nil))

        // Recycled cell label swap -> mutated.
        XCTAssertTrue(navTab.hasMutatedIdentity(liveType: "Button", liveLabel: "Discover", liveIdentifier: "home_tab_item"))
        XCTAssertEqual(
            navTab.liveIdentitySummary(liveType: "Button", liveLabel: "Discover", liveIdentifier: "home_tab_item"),
            #"Button label="Discover" id="home_tab_item""#
        )

        // Type change -> mutated.
        XCTAssertTrue(navTab.hasMutatedIdentity(liveType: "StaticText", liveLabel: "Feed", liveIdentifier: "home_tab_item"))

        // Identifier change (including host/bundle path normalization & symmetric empty) -> mutated.
        XCTAssertTrue(navTab.hasMutatedIdentity(liveType: "Button", liveLabel: "Feed", liveIdentifier: "/Users/dev/App.app/other_tab_item"))
        XCTAssertTrue(navTab.hasMutatedIdentity(liveType: "Button", liveLabel: "Feed", liveIdentifier: nil))
        let pathIdEntry = RefEntry(
            ref: "@ab12cd",
            uid: "uid-icon",
            normalizedType: "Image",
            identifier: "diamond_icon@3x.png"
        )
        XCTAssertFalse(
            pathIdEntry.hasMutatedIdentity(
                liveType: "Image",
                liveLabel: nil,
                liveIdentifier: "/Users/dev/DerivedData/Shop.app/diamond_icon@3x.png"
            )
        )
        XCTAssertTrue(
            pathIdEntry.hasMutatedIdentity(
                liveType: "Image",
                liveLabel: nil,
                liveIdentifier: "/Users/dev/DerivedData/Shop.app/coin_icon@3x.png"
            )
        )
        XCTAssertTrue(pathIdEntry.hasMutatedIdentity(liveType: "Image", liveLabel: nil, liveIdentifier: nil))
        XCTAssertTrue(pathIdEntry.hasMutatedIdentity(liveType: "Image", liveLabel: nil, liveIdentifier: ""))

        // Symmetric empty vs non-empty label transitions -> mutated (no regex / empty heuristics).
        let giftBtn = RefEntry(ref: "@111bbb", uid: "uid-gift", normalizedType: "Button", text: "gift_icon", rawLabel: "gift_icon")
        XCTAssertTrue(giftBtn.hasMutatedIdentity(liveType: "Button", liveLabel: nil, liveIdentifier: nil))
        XCTAssertTrue(giftBtn.hasMutatedIdentity(liveType: "Button", liveLabel: "   ", liveIdentifier: nil))

        let emptyCell = RefEntry(ref: "@222bbb", uid: "uid-empty", normalizedType: "StaticText", text: nil, rawLabel: nil)
        XCTAssertTrue(emptyCell.hasMutatedIdentity(liveType: "StaticText", liveLabel: "Loaded Item", liveIdentifier: nil))

        // Dynamic/numeric label changes on non-editable controls -> strictly rejected (zero regex).
        let nonEditablePairs: [(String, String)] = [
            ("04:27", "04:25"),
            ("1369", "1371"),
            ("93", "99+"),
            ("3.4K", "3.5K"),
            ("500 pts", "520 pts"),
            ("ID:177433", "ID:165121"),
            ("10", "0"),
        ]
        for (before, after) in nonEditablePairs {
            let entry = RefEntry(ref: "@333ccc", uid: "uid-ctr", normalizedType: "Button", text: before, rawLabel: before)
            XCTAssertTrue(
                entry.hasMutatedIdentity(liveType: "Button", liveLabel: after, liveIdentifier: nil),
                "Expected S1a strict rejection for '\(before)' -> '\(after)'"
            )
        }

        // Editable input types skip label checks while still validating type and identifier.
        for editableType in ["TextField", "SecureTextField", "SearchField", "TextView"] {
            let input = RefEntry(
                ref: "@444ddd",
                uid: "uid-input",
                normalizedType: editableType,
                text: "Search",
                rawLabel: "Search",
                identifier: "search_input"
            )
            XCTAssertFalse(input.hasMutatedIdentity(liveType: editableType, liveLabel: "Typed text", liveIdentifier: "search_input"))
            XCTAssertFalse(input.hasMutatedIdentity(liveType: editableType, liveLabel: nil, liveIdentifier: "search_input"))
            XCTAssertTrue(input.hasMutatedIdentity(liveType: "StaticText", liveLabel: "Search", liveIdentifier: "search_input"))
            XCTAssertTrue(input.hasMutatedIdentity(liveType: editableType, liveLabel: "Search", liveIdentifier: "other_input"))
        }

        // FormatWithRefs populates rawLabel from node.raw.label even when title wins `text`.
        let node = IosUiNode(
            elementType: "Button",
            label: "Feed",
            title: "Feed Tab",
            frame: IosRectPt(x: 10, y: 100, width: 80, height: 40),
            uid: "uid-titled"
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
                children: [node]
            )
        )
        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        let ref = ShortRefHash.encode(uid: "uid-titled")
        XCTAssertEqual(formatted.refs[ref]?.text, "Feed Tab")
        XCTAssertEqual(formatted.refs[ref]?.rawLabel, "Feed")
        XCTAssertTrue(formatted.refs[ref]?.hasMutatedIdentity(liveType: "Button", liveLabel: "Discover", liveIdentifier: nil) == true)
        XCTAssertTrue(formatted.refs[ref]?.hasMutatedIdentity(liveType: "Button", liveLabel: "Feed", liveIdentifier: nil) == false)

        // Single-batch upsert overflow keeps activeUids bounded to capacity.
        let tiny = ElementRefRegistry(capacity: 16)
        var batch: [String: RefEntry] = [:]
        for i in 0..<24 {
            let uid = "uid-batch-\(i)"
            let r = ShortRefHash.encode(uid: uid)
            batch[r] = RefEntry(ref: r, uid: uid, normalizedType: "Button", text: "B\(i)", rawLabel: "B\(i)")
        }
        let evicted = tiny.upsert(batch)
        XCTAssertEqual(evicted.count, 8)
        XCTAssertEqual(tiny.activeUids.count, 16)
        for ev in evicted {
            XCTAssertFalse(tiny.activeUids.contains(ev))
        }
    }

    func testAnonymousShellDisjointBoundsGuardCatchesRecycledCellsWithoutFalseBlockingNamedOrEditableNodes() {
        // PixelBounds.intersects edge cases: strict half-open intervals (adjacent grid cells are disjoint).
        let rightCard = PixelBounds(left: 786, top: 811, right: 1157, bottom: 991)
        let leftCard = PixelBounds(left: 45, top: 811, right: 416, bottom: 991)
        let middleCard = PixelBounds(left: 416, top: 811, right: 786, bottom: 991)
        XCTAssertTrue(rightCard.intersects(rightCard))
        XCTAssertTrue(rightCard.intersects(PixelBounds(left: 780, top: 820, right: 1150, bottom: 1000)))
        XCTAssertTrue(rightCard.intersects(PixelBounds(left: 1156, top: 990, right: 1200, bottom: 1020)))
        XCTAssertFalse(leftCard.intersects(middleCard), "Edge-touching adjacent grid cells must not intersect")
        XCTAssertFalse(rightCard.intersects(leftCard))
        XCTAssertFalse(rightCard.intersects(.empty))

        // CompactTreeFormatter.formatWithRefs records snapshotBoundsPx for emitted refs.
        let bagCellNode = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 262, y: 270.33, width: 123.67, height: 60),
            uid: "uid-bag-cell"
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 402, height: 874),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 402, height: 874),
                children: [bagCellNode]
            )
        )
        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 402,
            screenHeightPt: 874,
            scale: 3,
            rotation: 0,
            includeInvisible: false
        )
        let bagRef = ShortRefHash.encode(uid: "uid-bag-cell")
        let bagEntry = formatted.refs[bagRef]!
        XCTAssertTrue(bagEntry.isAnonymousShell)
        XCTAssertEqual(bagEntry.snapshotBoundsPx, PixelBounds(left: 786, top: 811, right: 1157, bottom: 991))

        let liveProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 15, y: 270.33, width: 123.67, height: 60),
            normalizedType: "Cell",
            label: nil,
            identifier: nil
        )
        // Same or overlapping bounds (slight shift / partial scroll) -> allowed.
        XCTAssertNil(bagEntry.invalidationError(for: liveProbe, liveBoundsPx: rightCard))
        XCTAssertNil(bagEntry.invalidationError(for: liveProbe, liveBoundsPx: PixelBounds(left: 760, top: 830, right: 1130, bottom: 1010)))
        // Offscreen empty liveBoundsPx -> not evicted here (handled by visible-area check so timeout_ms can retry).
        XCTAssertNil(bagEntry.invalidationError(for: liveProbe, liveBoundsPx: .empty))
        // Adjacent non-overlapping cell or teleported recycled cell -> .staleElement with factual bounds!
        let adjacentErr = bagEntry.invalidationError(for: liveProbe, liveBoundsPx: middleCard)
        XCTAssertEqual(adjacentErr?.code, .staleElement)
        let teleportErr = bagEntry.invalidationError(for: liveProbe, liveBoundsPx: leftCard)
        XCTAssertEqual(teleportErr?.code, .staleElement)
        XCTAssertTrue(teleportErr?.message.contains("[786,811][1157,991]") == true, teleportErr?.message ?? "")
        XCTAssertTrue(teleportErr?.message.contains("[45,811][416,991]") == true, teleportErr?.message ?? "")

        // Named controls (text, label, rawLabel, or identifier) and editable inputs are NEVER rejected by disjoint bounds.
        let exemptEntries: [RefEntry] = [
            RefEntry(ref: "@100001", uid: "u1", normalizedType: "Button", text: "OK", snapshotBoundsPx: rightCard),
            RefEntry(ref: "@100002", uid: "u2", normalizedType: "StaticText", rawLabel: "Bag", snapshotBoundsPx: rightCard),
            RefEntry(ref: "@100003", uid: "u3", normalizedType: "Image", identifier: "bag_icon", snapshotBoundsPx: rightCard),
            RefEntry(ref: "@100004", uid: "u4", normalizedType: "TextField", snapshotBoundsPx: rightCard),
            RefEntry(ref: "@100005", uid: "u5", normalizedType: "SecureTextField", snapshotBoundsPx: rightCard),
        ]
        for entry in exemptEntries {
            XCTAssertFalse(entry.isAnonymousShell, "Expected \(entry.ref) to be exempt from anonymous shell guard")
            XCTAssertFalse(entry.hasDisjointAnonymousBounds(liveBoundsPx: leftCard))
            let matchingProbe = ElementProbeResult(
                isValid: true,
                isVisible: true,
                visiblePointPt: nil,
                framePt: IosRectPt(x: 15, y: 270.33, width: 123.67, height: 60),
                normalizedType: entry.normalizedType,
                label: entry.rawLabel,
                identifier: entry.identifier
            )
            XCTAssertNil(entry.invalidationError(for: matchingProbe, liveBoundsPx: leftCard))
        }
    }
}
