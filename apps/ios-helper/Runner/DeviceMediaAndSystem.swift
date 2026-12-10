import Foundation
import TeaIosCore
import UIKit
import XCTest

internal struct CapturedScreenshot: Sendable {
    let data: Data
    let widthPx: Int
    let heightPx: Int
}

/// Device-local media and system primitives: public-API JPEG screenshots, DSH pure-dispatch
/// clipboard write, system URL opening, and idempotent application termination.
@MainActor
internal final class DeviceMediaAndSystem {
    /// Captures a physical-pixel JPEG screenshot using public `XCUIScreen.main.screenshot()`
    /// inside an `autoreleasepool` to prevent jetsam memory spikes on real devices.
    func captureScreenshot(quality: Int) throws -> CapturedScreenshot {
        let clampedQuality = min(100, max(1, quality))
        return try autoreleasepool {
            let rawImage = XCUIScreen.main.screenshot().image
            let normalizedImage: UIImage
            if rawImage.imageOrientation == .up {
                normalizedImage = rawImage
            } else {
                let format = UIGraphicsImageRendererFormat()
                format.scale = rawImage.scale
                format.opaque = true
                let renderer = UIGraphicsImageRenderer(size: rawImage.size, format: format)
                normalizedImage = renderer.image { _ in
                    rawImage.draw(in: CGRect(origin: .zero, size: rawImage.size))
                }
            }

            let widthPx: Int
            let heightPx: Int
            if let cgImage = normalizedImage.cgImage {
                widthPx = cgImage.width
                heightPx = cgImage.height
            } else {
                // `normalizedImage` is already normalized to `.up` and `UIImage.size` is already oriented.
                let rawW = max(0, Int((normalizedImage.size.width * normalizedImage.scale).rounded()))
                let rawH = max(0, Int((normalizedImage.size.height * normalizedImage.scale).rounded()))
                (widthPx, heightPx) = SnapshotPolicy.normalizeScreenshotPixelSize(
                    width: rawW,
                    height: rawH,
                    isRotated90: false
                )
            }

            guard widthPx > 0, heightPx > 0 else {
                throw HelperCommandError(
                    code: .screenshotFailed,
                    message: "Captured screenshot has invalid pixel dimensions (\(widthPx)x\(heightPx))."
                )
            }

            let compression = CGFloat(clampedQuality) / 100.0
            guard let jpegData = normalizedImage.jpegData(compressionQuality: compression),
                  SnapshotPolicy.isValidJpegData(jpegData)
            else {
                throw HelperCommandError(
                    code: .screenshotFailed,
                    message: "Failed to encode screenshot to valid JPEG data."
                )
            }

            return CapturedScreenshot(data: jpegData, widthPx: widthPx, heightPx: heightPx)
        }
    }

    /// Pure DSH clipboard dispatch: writes `text` to `UIPasteboard.general.string` with zero
    /// foreground app switching and zero read-back verification.
    func setClipboard(text: String) throws -> SimpleResponse {
        guard !text.isEmpty else {
            throw HelperCommandError(
                code: .badRequest,
                message: "text must be a non-empty string."
            )
        }
        UIPasteboard.general.string = text
        return SimpleResponse(ok: true, detail: "clipboard dispatched (\(text.count) chars)")
    }

    /// Validates and opens a URL via the public `XCUIDevice.shared.system.open(_:)` API.
    func openUrl(_ rawUrl: String) throws -> SimpleResponse {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HelperCommandError(code: .badRequest, message: "url must be a non-empty string.")
        }
        let hasInvalidChar = trimmed.unicodeScalars.contains { scalar in
            CharacterSet.whitespacesAndNewlines.contains(scalar) || CharacterSet.controlCharacters.contains(scalar)
        }
        guard !hasInvalidChar,
              let url = URL(string: trimmed),
              let scheme = url.scheme,
              let firstScalar = scheme.unicodeScalars.first,
              CharacterSet.letters.contains(firstScalar)
        else {
            throw HelperCommandError(
                code: .badRequest,
                message: "url must be a valid URL with an explicit scheme and no whitespace or control characters."
            )
        }

        XCUIDevice.shared.system.open(url)
        return SimpleResponse(ok: true, detail: "opened \(trimmed)")
    }

    /// Idempotently terminates the application identified by `bundleId`.
    func terminateApp(bundleId: String) throws -> SimpleResponse {
        let trimmed = bundleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HelperCommandError(
                code: .badRequest,
                message: "app_id must be a non-empty bundle identifier."
            )
        }
        XCUIApplication(bundleIdentifier: trimmed).terminate()
        return SimpleResponse(ok: true, detail: "terminated \(trimmed)")
    }
}
