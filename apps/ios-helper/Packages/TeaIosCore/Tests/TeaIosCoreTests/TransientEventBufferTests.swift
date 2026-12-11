import XCTest
@testable import TeaIosCore

final class TransientEventBufferTests: XCTestCase {
    func testKeyboardEdgeTriggerAndDrainCursor() {
        let buffer = TransientEventBuffer()
        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: false, banners: [], nowUptime: 100.0, nowEpochMs: 1000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 100.1).isEmpty)

        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: true, banners: [], nowUptime: 101.0, nowEpochMs: 2000)
        let first = buffer.drainUnseenEvents(nowUptime: 101.1)
        XCTAssertEqual(first.map(\.kind), ["keyboard_shown"])
        XCTAssertEqual(first.first?.pkg, "com.example.app")

        // Same state produces no duplicate event.
        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: true, banners: [], nowUptime: 102.0, nowEpochMs: 3000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 102.1).isEmpty)

        // Unsampled lightweight /state (keyboardVisible: nil) preserves state without emitting transitions.
        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: nil, banners: nil, nowUptime: 102.5, nowEpochMs: 3500)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 102.6).isEmpty)

        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: false, banners: [], nowUptime: 103.0, nowEpochMs: 4000)
        let second = buffer.drainUnseenEvents(nowUptime: 103.1)
        XCTAssertEqual(second.map(\.kind), ["keyboard_hidden"])
    }

    func testDedupeWindowAndActionBoundaryReset() {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 10.0, nowEpochMs: 1000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 10.1).map(\.text), ["Saved"])

        // Banner disappears then reappears within 6s inside same action boundary -> deduped.
        buffer.recordObservations(keyboardVisible: false, banners: [], nowUptime: 11.0, nowEpochMs: 2000)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 12.0, nowEpochMs: 3000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 12.1).isEmpty)

        // Action boundary resets dedupe scope so reappearing banner is recorded again.
        buffer.recordObservations(keyboardVisible: false, banners: [], nowUptime: 12.5, nowEpochMs: 3500)
        buffer.markActionBoundary(nowUptime: 12.6)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 13.0, nowEpochMs: 4000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 13.1).map(\.text), ["Saved"])
    }

    func testTtlEvictionRingCapacityAndLookbackMatching() throws {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        for i in 0..<95 {
            buffer.recordObservations(
                keyboardVisible: false,
                banners: ["Banner \(i)"],
                nowUptime: 100.0 + Double(i) * 0.01,
                nowEpochMs: Int64(1000 + i)
            )
        }
        let drained = buffer.drainUnseenEvents(nowUptime: 102.0)
        XCTAssertEqual(drained.count, 80)
        XCTAssertEqual(drained.first?.text, "Banner 15")
        XCTAssertEqual(drained.last?.text, "Banner 94")

        // Within 2s lookback matches latest banner.
        let hit = try buffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: .contains,
            pattern: "Banner 94",
            nowUptime: 102.5
        )
        XCTAssertEqual(hit?.text, "Banner 94")

        // Beyond 2s lookback misses.
        let outsideLookback = try buffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: .contains,
            pattern: "Banner 94",
            nowUptime: 105.0
        )
        XCTAssertNil(outsideLookback)

        // Beyond 30s TTL evicts old events.
        buffer.recordObservations(keyboardVisible: false, banners: ["Fresh"], nowUptime: 140.0, nowEpochMs: 99_000)
        let freshOnly = buffer.drainUnseenEvents(nowUptime: 140.1)
        XCTAssertEqual(freshOnly.map(\.text), ["Fresh"])
    }

    func testUnsampledNilBannersPreserveActiveStateAndMatchModesValidateAndFilter() throws {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        buffer.recordObservations(keyboardVisible: false, banners: ["Order #42 Shipped"], nowUptime: 10.0, nowEpochMs: 1000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 10.1).map(\.text), ["Order #42 Shipped"])

        // Unsampled /state (banners: nil) must NOT clear activeBannerTexts, so the same lingering banner
        // seen after dedupeSec does not re-emit spuriously.
        buffer.recordObservations(keyboardVisible: false, banners: nil, nowUptime: 18.0, nowEpochMs: 9000)
        buffer.recordObservations(keyboardVisible: false, banners: ["Order #42 Shipped"], nowUptime: 19.0, nowEpochMs: 10_000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 19.1).isEmpty)

        // Exact & regex modes + afterSeq polling path (enforceLookback: false).
        let beforeSeq = buffer.currentSeq
        buffer.recordObservations(keyboardVisible: false, banners: ["Code: 987654"], nowUptime: 25.0, nowEpochMs: 16_000)
        let exactHit = try buffer.findMatchingEvent(
            mode: .exact,
            pattern: "code: 987654",
            nowUptime: 30.0,
            afterSeq: beforeSeq,
            enforceLookback: false
        )
        XCTAssertEqual(exactHit?.text, "Code: 987654")
        let regexHit = try buffer.findMatchingEvent(
            mode: .regex,
            pattern: "code:\\s*\\d{6}",
            nowUptime: 30.0,
            afterSeq: beforeSeq,
            enforceLookback: false
        )
        XCTAssertEqual(regexHit?.text, "Code: 987654")

        // Blank pattern or invalid regex throws .invalidSelector.
        XCTAssertThrowsError(
            try buffer.findMatchingEvent(mode: .contains, pattern: "   ", nowUptime: 30.0)
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .invalidSelector)
        }
        XCTAssertThrowsError(
            try buffer.findMatchingEvent(mode: .regex, pattern: "[unclosed", nowUptime: 30.0)
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .invalidSelector)
        }

        // 200-char cap and clear() reset.
        let longText = String(repeating: "a", count: 250)
        buffer.recordObservations(keyboardVisible: false, banners: [longText], nowUptime: 31.0, nowEpochMs: 22_000)
        let drained = buffer.drainUnseenEvents(nowUptime: 31.1)
        XCTAssertEqual(drained.last?.text.count, 200)
        XCTAssertTrue(drained.last?.text.hasSuffix("…") ?? false)

        buffer.clear()
        XCTAssertNil(try buffer.findMatchingEvent(mode: .contains, pattern: "987654", nowUptime: 31.2, enforceLookback: false))
    }
}
