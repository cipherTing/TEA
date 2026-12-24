import XCTest
@testable import TeaIosCore

final class ProtocolModelsTests: XCTestCase {
    func testProtocolModelsCodableRoundTrip() throws {
        let ping = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: nil
        )
        XCTAssertEqual(ping.service, "tea-helper")
        XCTAssertTrue(ping.supportsClickElementDuration)
        let encoded = try JSONEncoder().encode(ping)
        let encodedJson = String(data: encoded, encoding: .utf8) ?? ""
        XCTAssertTrue(encodedJson.contains("\"service\":\"tea-helper\""), "Expected service tea-helper: \(encodedJson)")
        XCTAssertTrue(
            encodedJson.contains("\"supportsClickElementDuration\":true"),
            "Expected supportsClickElementDuration=true: \(encodedJson)"
        )
        let jsonObject = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        let rawFlag = try XCTUnwrap(jsonObject["supportsClickElementDuration"] as? NSNumber)
        XCTAssertEqual(CFGetTypeID(rawFlag), CFBooleanGetTypeID(), "supportsClickElementDuration must encode as JSON boolean, not number/string")
        XCTAssertTrue(rawFlag.boolValue)
        XCTAssertFalse(encodedJson.contains("tokenSet"), "PingResponse must not include tokenSet: \(encodedJson)")
        XCTAssertFalse(encodedJson.contains("rotation"), "Unknown rotation must be omitted from JSON: \(encodedJson)")
        XCTAssertFalse(encodedJson.contains("safe_area"), "PingResponse must not include safe_area: \(encodedJson)")
        let decoded = try JSONDecoder().decode(PingResponse.self, from: encoded)
        XCTAssertEqual(decoded, ping)

        let legacyPing = try JSONDecoder().decode(
            PingResponse.self,
            from: Data(#"{"ok":true,"service":"tea-helper","width_pt":393,"height_pt":852,"scale":3}"#.utf8)
        )
        XCTAssertFalse(legacyPing.supportsClickElementDuration)

        let explicitFalsePing = try JSONDecoder().decode(
            PingResponse.self,
            from: Data(#"{"ok":true,"service":"tea-helper","width_pt":393,"height_pt":852,"scale":3,"supportsClickElementDuration":false}"#.utf8)
        )
        XCTAssertFalse(explicitFalsePing.supportsClickElementDuration)

        let explicitNullPing = try JSONDecoder().decode(
            PingResponse.self,
            from: Data(#"{"ok":true,"service":"tea-helper","width_pt":393,"height_pt":852,"scale":3,"supportsClickElementDuration":null}"#.utf8)
        )
        XCTAssertFalse(explicitNullPing.supportsClickElementDuration)

        let pingWithRotation = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 90
        )
        XCTAssertEqual(try JSONDecoder().decode(PingResponse.self, from: try JSONEncoder().encode(pingWithRotation)), pingWithRotation)

        let errorCodes: [HelperErrorCode] = [
            .badRequest, .invalidArgument, .setTextFailed, .keyFailed, .unsupportedKey,
            .displayMetricsUnavailable, .screenGeometryChanged,
            .internalError, .invalidSelector,
            .elementNotFound, .staleElement, .targetOccluded,
            .screenshotFailed, .clipboardFailed, .deviceLocked, .appNotReady, .timeout,
        ]
        XCTAssertEqual(errorCodes.count, 17)
        XCTAssertEqual(HelperErrorCode.allCases.count, 17)
        XCTAssertEqual(HelperErrorCode.invalidArgument.rawValue, "invalid_argument")
        XCTAssertEqual(HelperErrorCode.setTextFailed.rawValue, "set_text_failed")
        XCTAssertEqual(HelperErrorCode.staleElement.rawValue, "stale_element")
        XCTAssertEqual(HelperErrorCode.timeout.rawValue, "timeout")
    }

    func testNewRealDeviceProtocolModelsRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        for code in [HelperErrorCode.setTextFailed, .screenshotFailed, .clipboardFailed, .deviceLocked, .appNotReady] {
            let err = HelperErrorResponse(ok: false, error: HelperErrorInfo(code: code, message: "msg"))
            let encoded = try encoder.encode(err)
            let decoded = try decoder.decode(HelperErrorResponse.self, from: encoded)
            XCTAssertEqual(decoded, err)
        }

        let clipReq = SetClipboardRequest(text: "hello clipboard")
        XCTAssertEqual(try decoder.decode(SetClipboardRequest.self, from: try encoder.encode(clipReq)), clipReq)

        let urlReq = OpenUrlRequest(url: "https://example.com/path?a=1")
        XCTAssertEqual(try decoder.decode(OpenUrlRequest.self, from: try encoder.encode(urlReq)), urlReq)

        let termReq = TerminateAppRequest(app_id: "com.apple.Preferences")
        let termEncoded = try encoder.encode(termReq)
        let termJson = String(data: termEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(termJson.contains("\"app_id\":\"com.apple.Preferences\""), "Expected app_id wire key: \(termJson)")
        XCTAssertEqual(
            try decoder.decode(TerminateAppRequest.self, from: Data(#"{"app_id":"com.apple.Preferences"}"#.utf8)),
            termReq
        )

        let pingWithEpoch = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 0,
            now_epoch_ms: 1_700_000_999_123
        )
        let pingEncoded = try encoder.encode(pingWithEpoch)
        let pingJson = String(data: pingEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(pingJson.contains("\"now_epoch_ms\":1700000999123"), "Expected now_epoch_ms wire key: \(pingJson)")
        XCTAssertEqual(try decoder.decode(PingResponse.self, from: pingEncoded), pingWithEpoch)

        let pingWithoutEpoch = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: nil,
            now_epoch_ms: nil
        )
        let pingNoEpochJson = String(data: try encoder.encode(pingWithoutEpoch), encoding: .utf8) ?? ""
        XCTAssertFalse(pingNoEpochJson.contains("now_epoch_ms"), "nil now_epoch_ms must be omitted: \(pingNoEpochJson)")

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

        let setText = SetTextRequest(text: "hello@example.com")
        XCTAssertEqual(try decoder.decode(SetTextRequest.self, from: try encoder.encode(setText)), setText)

        let cleanResp = SimpleResponse(ok: true, detail: "clicked")
        let cleanJson = String(data: try encoder.encode(cleanResp), encoding: .utf8) ?? ""
        XCTAssertFalse(cleanJson.contains("warning"), "nil warning must be omitted from JSON: \(cleanJson)")
        XCTAssertEqual(try decoder.decode(SimpleResponse.self, from: try encoder.encode(cleanResp)), cleanResp)

        let warnedResp = SimpleResponse(
            ok: true,
            detail: "clicked",
            warning: "ambiguous: matched 2 elements; acted on matchIndex=0 by default."
        )
        let warnedEncoded = try encoder.encode(warnedResp)
        let warnedJson = String(data: warnedEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(warnedJson.contains("\"warning\":\"ambiguous:"), "Expected warning in JSON: \(warnedJson)")
        XCTAssertEqual(try decoder.decode(SimpleResponse.self, from: warnedEncoded), warnedResp)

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
            error: HelperErrorInfo(code: .targetOccluded, message: "Target occluded")
        )
        XCTAssertEqual(try decoder.decode(HelperErrorResponse.self, from: try encoder.encode(errResp)), errResp)

        let keyReq = KeyPressRequest(key: "backspace", count: 5)
        XCTAssertEqual(try decoder.decode(KeyPressRequest.self, from: try encoder.encode(keyReq)), keyReq)

        let swipeReq = SwipeRequest(x1: 500, y1: 1800, x2: 500, y2: 600, duration: 350)
        XCTAssertEqual(try decoder.decode(SwipeRequest.self, from: try encoder.encode(swipeReq)), swipeReq)

        let decodedScroll = try decoder.decode(
            SwipeRequest.self,
            from: Data(#"{"x1":500,"y1":1800,"x2":500,"y2":600,"duration":450,"hold_end":true}"#.utf8)
        )
        XCTAssertEqual(decodedScroll.hold_end, true)
        XCTAssertEqual(decodedScroll.duration, 450)
        let reencodedScroll = try decoder.decode(SwipeRequest.self, from: try encoder.encode(decodedScroll))
        XCTAssertEqual(reencodedScroll, decodedScroll)

        let decodedSwipe = try decoder.decode(
            SwipeRequest.self,
            from: Data(#"{"x1":500,"y1":1800,"x2":500,"y2":600,"hold_end":false}"#.utf8)
        )
        XCTAssertEqual(decodedSwipe.hold_end, false)
        XCTAssertNil(decodedSwipe.duration)
    }

    func testAccessibilityReadinessAndTargetAppRejection() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let readyResp = AccessibilityReadinessResponse(
            ok: true,
            ready: true,
            app: "com.example.demo",
            detail: nil
        )
        let readyData = try encoder.encode(readyResp)
        let readyJson = String(data: readyData, encoding: .utf8) ?? ""
        XCTAssertTrue(readyJson.contains("\"ready\":true"), "Expected ready:true: \(readyJson)")
        XCTAssertTrue(readyJson.contains("\"app\":\"com.example.demo\""), "Expected app bundle id: \(readyJson)")
        XCTAssertFalse(readyJson.contains("detail"), "nil detail must be omitted when ready: \(readyJson)")
        XCTAssertEqual(try decoder.decode(AccessibilityReadinessResponse.self, from: readyData), readyResp)

        let notReadyNilApp = AccessibilityReadinessResponse(
            ok: true,
            ready: false,
            app: nil,
            detail: "Waiting for com.example.demo to enter foreground."
        )
        let notReadyData = try encoder.encode(notReadyNilApp)
        let notReadyJson = String(data: notReadyData, encoding: .utf8) ?? ""
        XCTAssertTrue(notReadyJson.contains("\"ready\":false"), "Expected ready:false: \(notReadyJson)")
        XCTAssertTrue(notReadyJson.contains("\"app\":null"), "nil app must encode explicitly as null: \(notReadyJson)")
        XCTAssertTrue(notReadyJson.contains("\"detail\":\"Waiting for com.example.demo"), "Expected detail: \(notReadyJson)")
        XCTAssertEqual(try decoder.decode(AccessibilityReadinessResponse.self, from: notReadyData), notReadyNilApp)

        let clickValid = ElementActionRequest(
            ref: "@7k2mpq",
            timeout_ms: 500
        )
        XCTAssertEqual(try decoder.decode(ElementActionRequest.self, from: try encoder.encode(clickValid)), clickValid)
        XCTAssertNoThrow(try clickValid.validateTarget())

        let timedClickValid = ElementActionRequest(
            ref: "@7k2mpq",
            duration_ms: 800,
            timeout_ms: 500
        )
        XCTAssertEqual(try decoder.decode(ElementActionRequest.self, from: try encoder.encode(timedClickValid)), timedClickValid)
        XCTAssertNoThrow(try timedClickValid.validateTarget())

        let minDuration = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@7k2mpq","duration_ms":40}"#.utf8)
        )
        XCTAssertEqual(minDuration.duration_ms, 40)
        XCTAssertNoThrow(try minDuration.validateTarget())

        let maxDuration = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@7k2mpq","duration_ms":10000}"#.utf8)
        )
        XCTAssertEqual(maxDuration.duration_ms, 10_000)
        XCTAssertNoThrow(try maxDuration.validateTarget())

        let omittedDuration = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@7k2mpq"}"#.utf8)
        )
        XCTAssertNil(omittedDuration.duration_ms)

        let invalidDurationPayloads = [
            #"{"ref":"@7k2mpq","duration_ms":null}"#,
            #"{"ref":"@7k2mpq","duration_ms":"800"}"#,
            #"{"ref":"@7k2mpq","duration_ms":"40"}"#,
            #"{"ref":"@7k2mpq","duration_ms":40.5}"#,
            #"{"ref":"@7k2mpq","duration_ms":true}"#,
            #"{"ref":"@7k2mpq","duration_ms":false}"#,
            #"{"ref":"@7k2mpq","duration_ms":39}"#,
            #"{"ref":"@7k2mpq","duration_ms":10001}"#,
            #"{"ref":"@7k2mpq","duration_ms":-1}"#,
            #"{"ref":"@7k2mpq","duration_ms":9223372036854775808}"#,
            #"{"ref":"@7k2mpq","duration_ms":-9223372036854775809}"#,
            #"{"ref":"@7k2mpq","duration_ms":{}}"#,
            #"{"ref":"@7k2mpq","duration_ms":[]}"#,
        ]
        for payload in invalidDurationPayloads {
            XCTAssertThrowsError(
                try decoder.decode(ElementActionRequest.self, from: Data(payload.utf8)),
                payload
            ) { error in
                XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument, payload)
            }
        }

        for outOfRange in [0, 39, 10_001] {
            let direct = ElementActionRequest(ref: "@7k2mpq", duration_ms: outOfRange)
            XCTAssertThrowsError(try direct.validateTarget(), "duration_ms=\(outOfRange)") { error in
                XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
            }
        }

        let withExtraKey = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@7k2mpq","extra_ignored":true}"#.utf8)
        )
        XCTAssertEqual(withExtraKey.ref, "@7k2mpq")
        XCTAssertNoThrow(try withExtraKey.validateTarget())

        let textOnly = SetTextRequest(text: "1234")
        XCTAssertEqual(try decoder.decode(SetTextRequest.self, from: try encoder.encode(textOnly)), textOnly)

        // Optional pixel offsets decode/encode cleanly and reject non-finite values.
        let withOffset = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@7k2mpq","offset_x":12.5,"offset_y":-70}"#.utf8)
        )
        XCTAssertEqual(withOffset.offset_x, 12.5)
        XCTAssertEqual(withOffset.offset_y, -70)
        XCTAssertNoThrow(try withOffset.validateTarget())

        let nanOffsetRef = ElementActionRequest(ref: "@7k2mpq", offset_x: .nan, offset_y: 0)
        XCTAssertThrowsError(try nanOffsetRef.validateTarget()) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
        }
        let infOffsetRef = ElementActionRequest(ref: "@7k2mpq", offset_x: 0, offset_y: .infinity)
        XCTAssertThrowsError(try infOffsetRef.validateTarget()) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
        }
    }

    func testClickScreenRequestDurationValidation() throws {
        let decoder = JSONDecoder()

        let omitted = try decoder.decode(
            ClickScreenRequest.self,
            from: Data(#"{"x":100,"y":200,"description":"Save"}"#.utf8)
        )
        XCTAssertNil(omitted.duration_ms)

        let minReq = try decoder.decode(
            ClickScreenRequest.self,
            from: Data(#"{"x":100,"y":200,"description":"Save","duration_ms":40}"#.utf8)
        )
        XCTAssertEqual(minReq.duration_ms, 40)

        let maxReq = try decoder.decode(
            ClickScreenRequest.self,
            from: Data(#"{"x":100,"y":200,"description":"Save","duration_ms":10000}"#.utf8)
        )
        XCTAssertEqual(maxReq.duration_ms, 10_000)

        let invalidPayloads = [
            #"{"x":100,"y":200,"description":"Save","duration_ms":null}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":true}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":false}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":"800"}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":"40"}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":40.5}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":39}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":10001}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":0}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":-1}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":{}}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":[]}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":9223372036854775808}"#,
            #"{"x":100,"y":200,"description":"Save","duration_ms":-9223372036854775809}"#,
        ]
        for payload in invalidPayloads {
            XCTAssertThrowsError(
                try decoder.decode(ClickScreenRequest.self, from: Data(payload.utf8)),
                payload
            ) { error in
                XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument, payload)
            }
        }

        XCTAssertThrowsError(
            try decoder.decode(ClickScreenRequest.self, from: Data(#"{"y":200,"description":"Save"}"#.utf8))
        ) { error in
            XCTAssertTrue(error is DecodingError, "Expected DecodingError for missing required field, got \(error)")
        }
    }

    func testHelperErrorCodeHttpStatusCodeMappingIsExhaustiveAndNon200Non404() {
        let expected: [HelperErrorCode: Int] = [
            .badRequest: 400,
            .invalidArgument: 400,
            .invalidSelector: 400,
            .unsupportedKey: 400,
            .timeout: 408,
            .appNotReady: 409,
            .staleElement: 409,
            .deviceLocked: 409,
            .elementNotFound: 409,
            .targetOccluded: 409,
            .setTextFailed: 409,
            .keyFailed: 409,
            .screenGeometryChanged: 409,
            .internalError: 500,
            .screenshotFailed: 500,
            .displayMetricsUnavailable: 500,
            .clipboardFailed: 500,
        ]

        XCTAssertEqual(expected.count, HelperErrorCode.allCases.count)
        for code in HelperErrorCode.allCases {
            let status = code.httpStatusCode
            XCTAssertTrue((400...599).contains(status), "Expected 4xx/5xx for \(code), got \(status)")
            XCTAssertNotEqual(status, 200, "\(code) must never map to HTTP 200")
            XCTAssertNotEqual(status, 404, "\(code) must never map to HTTP 404 (reserved for unreachable/unknown route)")
            XCTAssertEqual(status, expected[code], "Unexpected HTTP status for \(code)")
        }
    }
}
