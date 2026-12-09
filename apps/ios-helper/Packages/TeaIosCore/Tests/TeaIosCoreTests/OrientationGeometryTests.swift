import XCTest
@testable import TeaIosCore

final class OrientationGeometryTests: XCTestCase {
    func testClockwiseRotationMatchesUIInterfaceOrientationAndReturnsNilWhenUnknown() {
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 1), 0)
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 3), 90)
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 2), 180)
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 4), 270)
        // Unknown (0), faceUp (5), faceDown (6) must never fabricate 0° or 90°.
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 0))
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 5))
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(deviceOrientationRaw: 6))
    }

    func testLandscapePointInvertsToPortraitSpringboardSpace() {
        // iPhone 17 Pro portrait: 393 x 852; landscape: 852 x 393
        let p0 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 200),
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 0
        )
        XCTAssertEqual(p0.x, 100, accuracy: 0.001)
        XCTAssertEqual(p0.y, 200, accuracy: 0.001)

        // 90° CW: (W_p - y, x) where W_p = appHeightPt = 393
        let p90 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 50),
            appWidthPt: 852,
            appHeightPt: 393,
            rotationDegrees: 90
        )
        XCTAssertEqual(p90.x, 343, accuracy: 0.001)
        XCTAssertEqual(p90.y, 100, accuracy: 0.001)

        // 270° CW: (y, H_p - x) where H_p = appWidthPt = 852
        let p270 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 50),
            appWidthPt: 852,
            appHeightPt: 393,
            rotationDegrees: 270
        )
        XCTAssertEqual(p270.x, 50, accuracy: 0.001)
        XCTAssertEqual(p270.y, 752, accuracy: 0.001)

        // 180°: (W - x, H - y)
        let p180 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 200),
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 180
        )
        XCTAssertEqual(p180.x, 293, accuracy: 0.001)
        XCTAssertEqual(p180.y, 652, accuracy: 0.001)
    }
}
