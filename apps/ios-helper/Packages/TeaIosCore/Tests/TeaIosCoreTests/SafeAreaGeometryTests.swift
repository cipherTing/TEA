import XCTest
@testable import TeaIosCore

final class SafeAreaGeometryTests: XCTestCase {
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
            rotation: nil
        )
        let encoded = try JSONEncoder().encode(ping)
        let encodedJson = String(data: encoded, encoding: .utf8) ?? ""
        XCTAssertFalse(encodedJson.contains("rotation"), "Unknown rotation must be omitted from JSON: \(encodedJson)")
        XCTAssertFalse(encodedJson.contains("safe_area"), "PingResponse must not include safe_area: \(encodedJson)")
        let decoded = try JSONDecoder().decode(PingResponse.self, from: encoded)
        XCTAssertEqual(decoded, ping)

        let pingWithRotation = PingResponse(
            tokenSet: true,
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 90
        )
        XCTAssertEqual(try JSONDecoder().decode(PingResponse.self, from: try JSONEncoder().encode(pingWithRotation)), pingWithRotation)

        let errorCodes: [HelperErrorCode] = [
            .badRequest, .noFocus, .notEditable, .keyFailed, .unsupportedKey,
            .interrupted, .displayMetricsUnavailable, .screenGeometryChanged,
            .noTokenSet, .unauthorized, .internalError, .invalidSelector,
            .elementNotFound, .ambiguousElement, .elementIndexOutOfRange, .targetOccluded,
            .screenshotFailed, .clipboardFailed, .deviceLocked,
        ]
        XCTAssertEqual(errorCodes.count, 19)
        XCTAssertEqual(HelperErrorCode.allCases.count, 19)
    }

    func testNewRealDeviceProtocolModelsRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        XCTAssertEqual(HelperErrorCode.screenshotFailed.rawValue, "screenshot_failed")
        XCTAssertEqual(HelperErrorCode.clipboardFailed.rawValue, "clipboard_failed")
        XCTAssertEqual(HelperErrorCode.deviceLocked.rawValue, "device_locked")

        for code in [HelperErrorCode.screenshotFailed, .clipboardFailed, .deviceLocked] {
            let err = HelperErrorResponse(ok: false, error: HelperErrorInfo(code: code, message: "msg"))
            let encoded = try encoder.encode(err)
            let decoded = try decoder.decode(HelperErrorResponse.self, from: encoded)
            XCTAssertEqual(decoded, err)
        }

        let clipReq = SetClipboardRequest(text: "hello clipboard")
        XCTAssertEqual(try decoder.decode(SetClipboardRequest.self, from: try encoder.encode(clipReq)), clipReq)

        let urlReq = OpenUrlRequest(url: "https://example.com/path?a=1")
        XCTAssertEqual(try decoder.decode(OpenUrlRequest.self, from: try encoder.encode(urlReq)), urlReq)

        let termReq = TerminateAppRequest(appId: "com.apple.Preferences")
        let termEncoded = try encoder.encode(termReq)
        let termJson = String(data: termEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(termJson.contains("\"app_id\":\"com.apple.Preferences\""), "Expected app_id wire key: \(termJson)")
        XCTAssertEqual(
            try decoder.decode(TerminateAppRequest.self, from: Data(#"{"app_id":"com.apple.Preferences"}"#.utf8)),
            termReq
        )

        let pingWithEpoch = PingResponse(
            tokenSet: true,
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 0,
            nowEpochMs: 1_700_000_999_123
        )
        let pingEncoded = try encoder.encode(pingWithEpoch)
        let pingJson = String(data: pingEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(pingJson.contains("\"now_epoch_ms\":1700000999123"), "Expected now_epoch_ms wire key: \(pingJson)")
        XCTAssertEqual(try decoder.decode(PingResponse.self, from: pingEncoded), pingWithEpoch)

        let pingWithoutEpoch = PingResponse(
            tokenSet: true,
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: nil,
            nowEpochMs: nil
        )
        let pingNoEpochJson = String(data: try encoder.encode(pingWithoutEpoch), encoding: .utf8) ?? ""
        XCTAssertFalse(pingNoEpochJson.contains("now_epoch_ms"), "nil nowEpochMs must be omitted: \(pingNoEpochJson)")

        let unlockedState = StateResponse(
            ok: true,
            now_epoch_ms: 1_700_000_000_000,
            keyboard_visible: false,
            active_app: "com.apple.Preferences",
            events: [],
            locked: nil
        )
        let unlockedJson = String(data: try encoder.encode(unlockedState), encoding: .utf8) ?? ""
        XCTAssertFalse(unlockedJson.contains("locked"), "nil locked must be omitted: \(unlockedJson)")
        XCTAssertEqual(try decoder.decode(StateResponse.self, from: try encoder.encode(unlockedState)), unlockedState)

        let lockedState = StateResponse(
            ok: true,
            now_epoch_ms: 1_700_000_000_001,
            keyboard_visible: false,
            active_app: nil,
            events: [],
            locked: true
        )
        let lockedEncoded = try encoder.encode(lockedState)
        let lockedJson = String(data: lockedEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(lockedJson.contains("\"locked\":true"), "Expected locked:true in JSON: \(lockedJson)")
        XCTAssertEqual(try decoder.decode(StateResponse.self, from: lockedEncoded), lockedState)
    }

    func testActiveRequestAndResponseDtosCodableRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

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

        let setText = SetTextRequest(
            text: "hello@example.com",
            append: false,
            target: ElementSelector(label: "Email", element_type: "TextField"),
            timeout_ms: 2500
        )
        XCTAssertEqual(try decoder.decode(SetTextRequest.self, from: try encoder.encode(setText)), setText)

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

        let errResp = HelperErrorResponse(
            ok: false,
            error: HelperErrorInfo(code: .targetOccluded, message: "Covered by keyboard")
        )
        XCTAssertEqual(try decoder.decode(HelperErrorResponse.self, from: try encoder.encode(errResp)), errResp)

        let keyReq = KeyPressRequest(key: "backspace", count: 5)
        XCTAssertEqual(try decoder.decode(KeyPressRequest.self, from: try encoder.encode(keyReq)), keyReq)

        let swipeReq = SwipeRequest(x1: 500, y1: 1800, x2: 500, y2: 600, duration: 350)
        XCTAssertEqual(try decoder.decode(SwipeRequest.self, from: try encoder.encode(swipeReq)), swipeReq)
    }
}
