import XCTest
@testable import TeaIosCore

final class SafeAreaGeometryTests: XCTestCase {
    func testClampSwipeStartingInBottomHomeBarSafeArea() {
        let insets = SafeAreaInsetsPx(top: 162, bottom: 102, left: 0, right: 0)
        let res = SafeAreaGeometry.clampSwipe(
            x1: 500,
            y1: 2480,
            x2: 500,
            y2: 700,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            insets: insets
        )

        XCTAssertEqual(res.x1, 500)
        XCTAssertEqual(res.y1, 2454)
        XCTAssertEqual(res.x2, 500)
        XCTAssertEqual(res.y2, 700)
        let warning = try? XCTUnwrap(res.warning)
        XCTAssertNotNil(warning)
        XCTAssertTrue(warning?.contains("(500,2480)->(500,700)") == true)
        XCTAssertTrue(warning?.contains("(500,2454)->(500,700)") == true)
    }

    func testSwipeInsideSafeAreaReturnsNilWarning() {
        let insets = SafeAreaInsetsPx(top: 162, bottom: 102, left: 0, right: 0)
        let res = SafeAreaGeometry.clampSwipe(
            x1: 500,
            y1: 2000,
            x2: 500,
            y2: 600,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            insets: insets
        )

        XCTAssertEqual(res.x1, 500)
        XCTAssertEqual(res.y1, 2000)
        XCTAssertEqual(res.x2, 500)
        XCTAssertEqual(res.y2, 600)
        XCTAssertNil(res.warning)
    }

    func testPxToPtConversion() {
        XCTAssertEqual(SafeAreaGeometry.pxToPt(1179, scale: 3.0), 393.0, accuracy: 0.0001)
        XCTAssertEqual(SafeAreaGeometry.pxToPt(786, scale: 2.0), 393.0, accuracy: 0.0001)
    }

    func testProtocolModelsCodableRoundTrip() throws {
        let jsonData = Data(#"{"text":"Save","match_mode":"exact"}"#.utf8)
        let selector = try JSONDecoder().decode(ElementSelector.self, from: jsonData)
        XCTAssertEqual(selector.text, "Save")
        XCTAssertEqual(selector.match_mode, .exact)
        XCTAssertEqual(selector.include_system_ui, false)

        let ping = PingResponse(
            tokenSet: true,
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 0,
            safe_area: SafeAreaInsetsPx(top: 162, bottom: 102, left: 0, right: 0)
        )
        let encoded = try JSONEncoder().encode(ping)
        let decoded = try JSONDecoder().decode(PingResponse.self, from: encoded)
        XCTAssertEqual(decoded, ping)

        let errorCodes: [HelperErrorCode] = [
            .badRequest, .noFocus, .notEditable, .keyFailed, .unsupportedKey,
            .interrupted, .displayMetricsUnavailable, .screenGeometryChanged,
            .noTokenSet, .unauthorized, .internalError, .invalidSelector,
            .elementNotFound, .ambiguousElement, .elementIndexOutOfRange, .targetOccluded,
        ]
        XCTAssertEqual(errorCodes.count, 16)
    }

    func testActiveRequestAndResponseDtosCodableRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        // FindElementsRequest (explicit and default include_system_ui = false)
        let findDefault = try decoder.decode(
            FindElementsRequest.self,
            from: Data(#"{"selector":{"text":"Settings"}}"#.utf8)
        )
        XCTAssertEqual(findDefault.selector.text, "Settings")
        XCTAssertFalse(findDefault.include_system_ui)
        XCTAssertNil(findDefault.limit)

        let findFull = FindElementsRequest(
            selector: ElementSelector(text: "Wi-Fi", element_type: "Switch", anchor_text: "Network", index: 0, match_mode: .contains, include_system_ui: true),
            include_system_ui: true,
            limit: 10
        )
        XCTAssertEqual(try decoder.decode(FindElementsRequest.self, from: try encoder.encode(findFull)), findFull)

        // SetTextRequest
        let setText = SetTextRequest(
            text: "hello@example.com",
            append: false,
            target: ElementSelector(label: "Email", element_type: "TextField"),
            timeout_ms: 2500
        )
        XCTAssertEqual(try decoder.decode(SetTextRequest.self, from: try encoder.encode(setText)), setText)

        // StateResponse
        let state = StateResponse(
            ok: true,
            now_epoch_ms: 1_700_000_123_456,
            keyboard_visible: true,
            active_app: "com.apple.Preferences",
            events: [
                HelperEventDto(kind: "keyboard_shown", epoch_ms: 1_700_000_123_000, pkg: "com.apple.Preferences", text: ""),
                HelperEventDto(kind: "notification", epoch_ms: 1_700_000_123_400, pkg: nil, text: "Saved"),
            ]
        )
        XCTAssertEqual(try decoder.decode(StateResponse.self, from: try encoder.encode(state)), state)

        // TransientWaitResponse (matched & timed out)
        let waitHit = TransientWaitResponse(
            ok: true,
            matched: true,
            timed_out: false,
            kind: TransientWaitResponse.transientKindNotification,
            text: "Copied",
            elapsed_ms: 120
        )
        XCTAssertEqual(try decoder.decode(TransientWaitResponse.self, from: try encoder.encode(waitHit)), waitHit)

        let waitMiss = TransientWaitResponse(
            ok: true,
            matched: false,
            timed_out: true,
            kind: nil,
            text: nil,
            elapsed_ms: 3000
        )
        XCTAssertEqual(try decoder.decode(TransientWaitResponse.self, from: try encoder.encode(waitMiss)), waitMiss)

        // HelperErrorResponse
        let errResp = HelperErrorResponse(
            ok: false,
            error: HelperErrorInfo(code: .targetOccluded, message: "Covered by keyboard")
        )
        XCTAssertEqual(try decoder.decode(HelperErrorResponse.self, from: try encoder.encode(errResp)), errResp)

        // KeyPressRequest
        let keyReq = KeyPressRequest(key: "backspace", count: 5)
        XCTAssertEqual(try decoder.decode(KeyPressRequest.self, from: try encoder.encode(keyReq)), keyReq)

        // SwipeRequest
        let swipeReq = SwipeRequest(x1: 500, y1: 1800, x2: 500, y2: 600, duration: 350)
        XCTAssertEqual(try decoder.decode(SwipeRequest.self, from: try encoder.encode(swipeReq)), swipeReq)
    }

    func testClampSwipeBothEndpointsOnAllEdges() {
        let insets = SafeAreaInsetsPx(top: 150, bottom: 100, left: 20, right: 30)
        let res = SafeAreaGeometry.clampSwipe(
            x1: 0,
            y1: 50,
            x2: 1179,
            y2: 2556,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            insets: insets
        )
        XCTAssertEqual(res.x1, 20)
        XCTAssertEqual(res.y1, 150)
        XCTAssertEqual(res.x2, 1149)
        XCTAssertEqual(res.y2, 2456)
        XCTAssertTrue(res.warning?.contains("(0,50)->(1179,2556)") == true)
        XCTAssertTrue(res.warning?.contains("(20,150)->(1149,2456)") == true)
    }
}
