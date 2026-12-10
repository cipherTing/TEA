import Foundation

/// Resolved logical display metrics and portrait baseline produced by `SnapshotPolicy.resolveDisplayMetrics`.
public struct ResolvedDisplayMetrics: Equatable, Sendable {
    public let widthPt: Double
    public let heightPt: Double
    public let scale: Double
    public let widthPx: Int
    public let heightPx: Int
    public let rotation: Int?
    public let portraitShortPt: Double
    public let portraitLongPt: Double
    public let portraitShortPx: Int?
    public let portraitLongPx: Int?
    public let isLandscape: Bool

    public init(
        widthPt: Double,
        heightPt: Double,
        scale: Double,
        widthPx: Int? = nil,
        heightPx: Int? = nil,
        rotation: Int?,
        portraitShortPt: Double,
        portraitLongPt: Double,
        portraitShortPx: Int? = nil,
        portraitLongPx: Int? = nil,
        isLandscape: Bool
    ) {
        self.widthPt = widthPt
        self.heightPt = heightPt
        self.scale = scale
        self.widthPx = widthPx ?? max(0, Int((widthPt * scale).rounded()))
        self.heightPx = heightPx ?? max(0, Int((heightPt * scale).rounded()))
        self.rotation = rotation
        self.portraitShortPt = portraitShortPt
        self.portraitLongPt = portraitLongPt
        self.portraitShortPx = portraitShortPx
        self.portraitLongPx = portraitLongPx
        self.isLandscape = isLandscape
    }

    public var sizePt: IosSizePt {
        IosSizePt(width: widthPt, height: heightPt)
    }
}

/// Cached portrait display baseline resolved from a prior live SpringBoard observation.
public struct DisplayBaseline: Equatable, Sendable {
    public let portraitShortPt: Double
    public let portraitLongPt: Double
    public let scale: Double
    public let portraitShortPx: Int?
    public let portraitLongPx: Int?
    public let lastObservedLandscape: Bool

    public init(
        portraitShortPt: Double,
        portraitLongPt: Double,
        scale: Double,
        portraitShortPx: Int? = nil,
        portraitLongPx: Int? = nil,
        lastObservedLandscape: Bool
    ) {
        self.portraitShortPt = portraitShortPt
        self.portraitLongPt = portraitLongPt
        self.scale = scale
        self.portraitShortPx = portraitShortPx
        self.portraitLongPx = portraitLongPx
        self.lastObservedLandscape = lastObservedLandscape
    }
}

/// Pure-Swift snapshot budgets, IPC parameter clamping, bundle filtering, display metrics, and screenshot contract helpers.
public enum SnapshotPolicy {
    public static let maxTreeDepth = 50
    public static let hardMaxTreeDepth = 62
    public static let maxSnapshotChildren = 2000
    public static let maxTreeNodes = 4000
    public static let accessibilityDeadlineSec: TimeInterval = 2.0
    public static let springboardBudgetSec: TimeInterval = 1.2
    public static let activeAppBudgetSec: TimeInterval = 3.0

    public static let springboardBundleId = "com.apple.springboard"
    public static let contactsLimitedAccessBundleId = "com.apple.ContactsUI.LimitedAccessPromptView"
    public static let systemAlertBundleIds: [String] = [
        springboardBundleId,
        contactsLimitedAccessBundleId,
    ]

    public static let defaultScreenshotQuality = 80

    /// Clamps requested snapshot depth into the safe IPC range `1...62`.
    public static func clampMaxDepth(_ value: Int) -> Int {
        min(hardMaxTreeDepth, max(1, value))
    }

    /// Clamps requested snapshot children / array count to a positive integer (`>= 1`).
    public static func clampMaxChildren(_ value: Int) -> Int {
        max(1, value)
    }

    /// Builds bounded `XCAXClient_iOS` snapshot parameter overrides (`maxDepth`, `maxChildren`, `maxArrayCount`).
    public static func buildSnapshotParameters(
        maxDepth: Int = maxTreeDepth,
        maxChildren: Int = maxSnapshotChildren
    ) -> [String: Any] {
        let clampedDepth = clampMaxDepth(maxDepth)
        let clampedChildren = clampMaxChildren(maxChildren)
        return [
            "maxDepth": clampedDepth,
            "maxChildren": clampedChildren,
            "maxArrayCount": clampedChildren,
        ]
    }

    /// Extracts candidate bundle identifiers from a SpringBoard `sceneID:<bundleId>-...` identifier.
    public static func extractSceneBundleIds(from identifier: String) -> [String] {
        let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("sceneID:") else { return [] }
        let afterPrefix = String(trimmed.dropFirst("sceneID:".count))
        var out: [String] = []

        if afterPrefix.hasSuffix("-default") {
            let candidate = String(afterPrefix.dropLast("-default".count))
            if candidate.contains(".") && !out.contains(candidate) {
                out.append(candidate)
            }
            return out
        }

        var searchEnd = afterPrefix.endIndex
        while let hyphen = afterPrefix[..<searchEnd].lastIndex(of: "-") {
            let candidate = String(afterPrefix[..<hyphen])
            if candidate.contains(".") && !out.contains(candidate) {
                out.append(candidate)
            }
            searchEnd = hyphen
        }
        if afterPrefix.contains(".") && !out.contains(afterPrefix) {
            out.append(afterPrefix)
        }
        return out
    }

    /// Returns true when a bundle identifier belongs to the TEA helper runner, a dynamically resigned
    /// `*.xctrunner` bundle, or Apple's out-of-process keyboard helper (`com.apple.InputUI`).
    public static func isIgnoredHelperBundleId(_ bundleId: String, ownBundleIds: Set<String> = []) -> Bool {
        let lowered = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lowered.isEmpty else { return true }
        if lowered == "com.apple.inputui" { return true }
        if lowered == "dev.tea.ioshelper" || lowered.hasPrefix("dev.tea.ioshelper.") { return true }
        if lowered.hasSuffix(".xctrunner") { return true }
        for own in ownBundleIds {
            if own.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == lowered {
                return true
            }
        }
        return false
    }

    /// Parses and clamps the `GET /screenshot?quality=` query value (`1...100`, default `80`).
    /// Rejects non-integer strings with `.badRequest`.
    public static func parseScreenshotQuality(query: String?) throws -> Int {
        guard let raw = query?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return defaultScreenshotQuality
        }
        guard let parsed = Int(raw) else {
            throw HelperCommandError(
                code: .badRequest,
                message: "quality must be an integer between 1 and 100."
            )
        }
        return min(100, max(1, parsed))
    }

    /// Returns normalized `(widthPx, heightPx)` accounting for 90°/270° image orientations.
    public static func normalizeScreenshotPixelSize(
        width: Int,
        height: Int,
        isRotated90: Bool
    ) -> (Int, Int) {
        let safeWidth = max(0, width)
        let safeHeight = max(0, height)
        return isRotated90 ? (safeHeight, safeWidth) : (safeWidth, safeHeight)
    }

    /// Validates that `data` starts with the JPEG SOI marker (`0xFF 0xD8`).
    public static func isValidJpegData(_ data: Data) -> Bool {
        guard data.count >= 2 else { return false }
        let first = data[data.startIndex]
        let second = data[data.index(after: data.startIndex)]
        return first == 0xFF && second == 0xD8
    }

    /// Builds TEA's standard screenshot metadata HTTP headers.
    public static func screenshotHeaders(
        widthPx: Int,
        heightPx: Int,
        format: String = "jpeg"
    ) -> [String: String] {
        [
            "X-Tea-Width": "\(max(0, widthPx))",
            "X-Tea-Height": "\(max(0, heightPx))",
            "X-Tea-Format": format,
        ]
    }

    /// Resolves true display metrics in logical points and effective physical pixel scale without
    /// trusting compatibility-mode `XCTRunner.app` `UIWindowScene`/`UIScreen.bounds` (`320x480 pt`).
    ///
    /// Priority order for logical display dimensions:
    /// 1. Live `springboardSizePt` (paired with `nativeBoundsPx` aspect-validated scale for Display Zoom safety).
    /// 2. `cachedBaseline` previously resolved from SpringBoard.
    /// 3. `nativeBoundsPx / nativeScale` (immune to `XCTRunner.app` compatibility mode).
    /// 4. Last-resort `screenBoundsPt` + `screenScale` only when all hardware/SpringBoard signals are absent.
    public static func resolveDisplayMetrics(
        springboardSizePt: IosSizePt?,
        cachedBaseline: DisplayBaseline?,
        nativeBoundsPx: IosSizePt?,
        nativeScale: Double?,
        screenBoundsPt: IosSizePt?,
        screenScale: Double?,
        deviceOrientationRaw: Int
    ) throws -> ResolvedDisplayMetrics {
        func isValidSize(_ size: IosSizePt?) -> IosSizePt? {
            guard let size,
                  size.width.isFinite, size.width > 1,
                  size.height.isFinite, size.height > 1
            else {
                return nil
            }
            return size
        }

        func isValidScale(_ value: Double?) -> Double? {
            guard let value, value.isFinite, value > 0 else { return nil }
            return value
        }

        let validSb = isValidSize(springboardSizePt)
        let validNativeBounds = isValidSize(nativeBoundsPx)
        let validNativeScale = isValidScale(nativeScale)
        let validScreenBounds = isValidSize(screenBoundsPt)
        let validScreenScale = isValidScale(screenScale)
        let validCached: DisplayBaseline? = {
            guard let c = cachedBaseline,
                  c.portraitShortPt.isFinite, c.portraitShortPt > 1,
                  c.portraitLongPt.isFinite, c.portraitLongPt > 1,
                  c.scale.isFinite, c.scale > 0
            else {
                return nil
            }
            return c
        }()

        let portraitShortPt: Double
        let portraitLongPt: Double
        let effectiveScale: Double
        var exactPortraitShortPx: Int?
        var exactPortraitLongPx: Int?

        if let sb = validSb {
            portraitShortPt = min(sb.width, sb.height)
            portraitLongPt = max(sb.width, sb.height)

            if let nb = validNativeBounds {
                let natShort = min(nb.width, nb.height)
                let natLong = max(nb.width, nb.height)
                let scaleShort = natShort / portraitShortPt
                let scaleLong = natLong / portraitLongPt
                let maxScale = max(scaleShort, scaleLong)
                let aspectDiff = maxScale > 0 ? abs(scaleShort - scaleLong) / maxScale : 1.0
                if scaleShort.isFinite, scaleLong.isFinite,
                   scaleShort >= 0.5, scaleLong >= 0.5,
                   maxScale <= 8.0, aspectDiff <= 0.05
                {
                    effectiveScale = (scaleShort + scaleLong) / 2.0
                    exactPortraitShortPx = PixelBounds.safeRoundedInt(natShort)
                    exactPortraitLongPx = PixelBounds.safeRoundedInt(natLong)
                } else if let fallback = validNativeScale ?? validScreenScale {
                    effectiveScale = fallback
                } else {
                    throw HelperCommandError(
                        code: .displayMetricsUnavailable,
                        message: "Display scale is unavailable from UIScreen."
                    )
                }
            } else if let fallback = validNativeScale ?? validScreenScale {
                effectiveScale = fallback
            } else {
                throw HelperCommandError(
                    code: .displayMetricsUnavailable,
                    message: "Display scale is unavailable from UIScreen."
                )
            }
        } else if let cached = validCached {
            portraitShortPt = cached.portraitShortPt
            portraitLongPt = cached.portraitLongPt
            effectiveScale = cached.scale
            exactPortraitShortPx = cached.portraitShortPx
            exactPortraitLongPx = cached.portraitLongPx
        } else if let nb = validNativeBounds, let ns = validNativeScale {
            let natShort = min(nb.width, nb.height)
            let natLong = max(nb.width, nb.height)
            portraitShortPt = natShort / ns
            portraitLongPt = natLong / ns
            effectiveScale = ns
            exactPortraitShortPx = PixelBounds.safeRoundedInt(natShort)
            exactPortraitLongPx = PixelBounds.safeRoundedInt(natLong)
        } else if let bounds = validScreenBounds, let scale = validScreenScale ?? validNativeScale {
            portraitShortPt = min(bounds.width, bounds.height)
            portraitLongPt = max(bounds.width, bounds.height)
            effectiveScale = scale
        } else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable from SpringBoard and UIScreen."
            )
        }

        guard portraitShortPt.isFinite, portraitShortPt > 1,
              portraitLongPt.isFinite, portraitLongPt > 1,
              effectiveScale.isFinite, effectiveScale > 0
        else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Resolved display metrics are invalid."
            )
        }

        let rotation = OrientationGeometry.clockwiseRotationDegrees(
            deviceOrientationRaw: deviceOrientationRaw
        )
        let isLandscape: Bool
        if let rotation {
            isLandscape = (rotation == 90 || rotation == 270)
        } else if let sb = validSb, abs(sb.width - sb.height) > 0.5 {
            isLandscape = sb.width > sb.height
        } else if let cached = validCached {
            isLandscape = cached.lastObservedLandscape
        } else {
            isLandscape = false
        }

        let widthPt = isLandscape ? portraitLongPt : portraitShortPt
        let heightPt = isLandscape ? portraitShortPt : portraitLongPt
        let resolvedWidthPx: Int
        let resolvedHeightPx: Int
        if let shortPx = exactPortraitShortPx, let longPx = exactPortraitLongPx, shortPx > 0, longPx > 0 {
            resolvedWidthPx = isLandscape ? longPx : shortPx
            resolvedHeightPx = isLandscape ? shortPx : longPx
        } else {
            resolvedWidthPx = max(0, PixelBounds.safeRoundedInt(widthPt * effectiveScale) ?? 0)
            resolvedHeightPx = max(0, PixelBounds.safeRoundedInt(heightPt * effectiveScale) ?? 0)
        }

        return ResolvedDisplayMetrics(
            widthPt: widthPt,
            heightPt: heightPt,
            scale: effectiveScale,
            widthPx: resolvedWidthPx,
            heightPx: resolvedHeightPx,
            rotation: rotation,
            portraitShortPt: portraitShortPt,
            portraitLongPt: portraitLongPt,
            portraitShortPx: exactPortraitShortPx,
            portraitLongPx: exactPortraitLongPx,
            isLandscape: isLandscape
        )
    }
}
