import XCTest
@testable import TeaIosCore

final class ScreenshotContractTests: XCTestCase {
    func testParseScreenshotQualityDefaultsClampsAndRejectsInvalid() throws {
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: nil), 80)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "  "), 80)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "65"), 65)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "0"), 1)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "-20"), 1)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "150"), 100)

        for bad in ["abc", "80.5", "NaN"] {
            XCTAssertThrowsError(try SnapshotPolicy.parseScreenshotQuality(query: bad)) { err in
                XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
            }
        }
    }

    func testJpegSoiValidationAndHeadersGeneration() {
        XCTAssertTrue(SnapshotPolicy.isValidJpegData(Data([0xFF, 0xD8, 0xFF, 0xE0])))
        XCTAssertFalse(SnapshotPolicy.isValidJpegData(Data([0x89, 0x50, 0x4E, 0x47])))
        XCTAssertFalse(SnapshotPolicy.isValidJpegData(Data([0xFF])))
        XCTAssertFalse(SnapshotPolicy.isValidJpegData(Data()))

        let headers = SnapshotPolicy.screenshotHeaders(widthPx: 1179, heightPx: 2556)
        XCTAssertEqual(headers["X-Tea-Width"], "1179")
        XCTAssertEqual(headers["X-Tea-Height"], "2556")
        XCTAssertEqual(headers["X-Tea-Format"], "jpeg")

        let normal = SnapshotPolicy.normalizeScreenshotPixelSize(width: 1179, height: 2556, isRotated90: false)
        XCTAssertEqual(normal.0, 1179)
        XCTAssertEqual(normal.1, 2556)

        let rotated = SnapshotPolicy.normalizeScreenshotPixelSize(width: 1179, height: 2556, isRotated90: true)
        XCTAssertEqual(rotated.0, 2556)
        XCTAssertEqual(rotated.1, 1179)
    }
}
