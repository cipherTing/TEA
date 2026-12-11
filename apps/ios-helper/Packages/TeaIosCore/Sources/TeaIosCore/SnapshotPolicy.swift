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

/// Honest classification of XCTest/AX snapshot errors.
public enum SnapshotErrorKind: Equatable, Sendable {
    case appNotReady
    case timeout
    case internalError
}

/// Logical role of a UI hierarchy snapshot target for semantic error formatting.
public enum SnapshotTargetRole: Equatable, Sendable {
    case app
    case springBoard
    case externalSystemAlert
}

/// Pure-Swift snapshot budgets, bundle filtering, display metrics, error formatting, and screenshot contract helpers.
public enum SnapshotPolicy {
    public static let wdaErrorDomain = "dev.tea.helper.wda"
    /// Structured timeout codes produced by `TEAWDABridge` (`WDABridge.m`).
    public static let wdaTimeoutErrorCodes: Set<Int> = [3, 6, 9, 10]
    /// Human-readable error names for `TEAWDAErrorCode` values in `WDABridge.m`.
    public static let wdaErrorCodeNames: [Int: String] = [
        2: "ElementNotActive",
        3: "SnapshotTimeout",
        4: "SnapshotNil",
        5: "SpringBoardUnavailable",
        6: "SpringBoardTimeout",
        7: "SpringBoardNil",
        8: "ClipboardEncodeFailed",
        9: "TerminateTimeout",
        10: "SpringBoardFrameTimeout",
        11: "SpringBoardInvalidFrame",
        12: "ImageProcessingFailed",
        13: "TerminateFailed",
        14: "InvalidArgument",
    ]
    public static let maxTreeDepth = 50
    public static let hardMaxTreeDepth = 62
    public static let maxSnapshotChildren = 2000
    public static let maxTreeNodes = 4000
    public static let springboardBudgetSec: TimeInterval = 1.2
    public static let activeAppBudgetSec: TimeInterval = 3.0

    public static let springboardBundleId = "com.apple.springboard"
    public static let contactsLimitedAccessBundleId = "com.apple.ContactsUI.LimitedAccessPromptView"
    public static let systemAlertBundleIds: [String] = [
        springboardBundleId,
        contactsLimitedAccessBundleId,
    ]

    public static let defaultScreenshotQuality = 80

    /// Returns true when a bundle identifier belongs to the TEA helper runner, a dynamically resigned
    /// `*.xctrunner` bundle, or Apple's out-of-process keyboard helper (`com.apple.InputUI`).
    public static func isIgnoredHelperBundleId(_ bundleId: String, ownBundleIds: Set<String> = []) -> Bool {
        let lowered = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lowered.isEmpty else { return true }
        if lowered == "com.apple.inputui" { return true }
        if lowered == "dev.tea.helper" || lowered.hasPrefix("dev.tea.helper.") { return true }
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

    /// Builds TEA's standard tree metadata HTTP headers carrying the atomic foreground app bundle ID.
    public static func treeHeaders(activeApp: String) -> [String: String] {
        var headers: [String: String] = [:]
        let sanitized = activeApp
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !sanitized.isEmpty {
            headers["X-Tea-Active-App"] = sanitized
        }
        return headers
    }

    /// Collects unique non-empty error descriptions along an `NSError` underlying-error chain (up to depth 8).
    public static func errorDescriptions(from error: Error) -> [String] {
        var descriptions: [String] = []
        var current: NSError? = error as NSError
        var depth = 0
        while let err = current, depth < 8 {
            let desc = err.localizedDescription
            if !desc.isEmpty && !descriptions.contains(desc) {
                descriptions.append(desc)
            }
            current = err.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        if descriptions.isEmpty {
            descriptions.append(error.localizedDescription)
        }
        return descriptions
    }

    /// Extracts a concise error token directly from any Swift/Objective-C `Error`
    /// without dumping raw nested error stacks into user-facing error details.
    public static func extractShortErrorName(
        from error: Error,
        fallback: String = "UnexpectedError"
    ) -> String {
        let nsErr = error as NSError
        return extractShortErrorName(
            descriptions: errorDescriptions(from: error),
            domain: nsErr.domain,
            code: nsErr.code,
            fallback: fallback
        )
    }

    /// Extracts a concise error token (e.g. `kAXErrorIPCTimeout`, `ElementNotActive`, or `Domain#Code`)
    /// without dumping raw nested error stacks into user-facing error details.
    public static func extractShortErrorName(
        descriptions: [String],
        domain: String? = nil,
        code: Int? = nil,
        fallback: String = "SnapshotError"
    ) -> String {
        let joined = descriptions.joined(separator: "\n")
        if let regex = try? NSRegularExpression(pattern: "kAXError[A-Za-z0-9]+"),
           let match = regex.firstMatch(in: joined, range: NSRange(joined.startIndex..., in: joined)),
           let range = Range(match.range, in: joined)
        {
            return String(joined[range])
        }
        if let domain, let code, domain == wdaErrorDomain, let known = wdaErrorCodeNames[code] {
            return known
        }
        if let domain, !domain.isEmpty {
            if let code {
                return "\(domain)#\(code)"
            }
            return domain
        }
        if joined.range(of: "timed out", options: .caseInsensitive) != nil ||
            joined.range(of: "timeout", options: .caseInsensitive) != nil
        {
            return "Timeout"
        }
        return fallback
    }

    /// Formats a concise, semantic snapshot error message paired with only a short error name.
    public static func formatSnapshotErrorMessage(
        role: SnapshotTargetRole,
        bundleId: String,
        kind: SnapshotErrorKind,
        timeoutSec: TimeInterval? = nil,
        errorName: String
    ) -> String {
        let budgetText = timeoutSec.map { String(format: " within %.1fs", $0) } ?? ""
        switch (role, kind) {
        case (.app, .appNotReady):
            return "Target app '\(bundleId)' is still starting and its accessibility server is not registered yet (\(errorName))."
        case (.app, .timeout):
            return "Target app '\(bundleId)' did not respond to UI hierarchy snapshot\(budgetText); the main thread may be busy or animating (\(errorName))."
        case (.app, .internalError):
            if errorName == "ElementNotActive" {
                return "Target app '\(bundleId)' is no longer active or has exited before its UI hierarchy could be captured (\(errorName))."
            }
            return "Failed to capture UI hierarchy for target app '\(bundleId)' (\(errorName))."

        case (.springBoard, .appNotReady):
            return "System UI (SpringBoard) accessibility server is not ready (\(errorName))."
        case (.springBoard, .timeout):
            return "System overlay (SpringBoard) did not respond to UI hierarchy snapshot\(budgetText); a system animation or transition may be in progress (\(errorName))."
        case (.springBoard, .internalError):
            return "Failed to capture system UI (SpringBoard) hierarchy (\(errorName))."

        case (.externalSystemAlert, .appNotReady):
            return "External system alert '\(bundleId)' is not ready or was dismissed while capturing its UI hierarchy (\(errorName))."
        case (.externalSystemAlert, .timeout):
            return "External system alert '\(bundleId)' did not respond to UI hierarchy snapshot\(budgetText) (\(errorName))."
        case (.externalSystemAlert, .internalError):
            if errorName == "ElementNotActive" {
                return "External system alert '\(bundleId)' was dismissed or exited before its UI hierarchy could be captured (\(errorName))."
            }
            return "Failed to capture external system alert '\(bundleId)' hierarchy (\(errorName))."
        }
    }

    /// Classifies an XCTest/AX/WDA error honestly:
    /// - Only `kAXErrorServerNotFound` maps to `.appNotReady`.
    /// - `kAXErrorIPCTimeout`, IPC timeout, or structured WDA timeout codes map to `.timeout`.
    /// - Everything else (including generic `"Error getting main window"` without `kAXErrorServerNotFound`)
    ///   maps to `.internalError`.
    public static func classifySnapshotError(
        descriptions: [String],
        domain: String? = nil,
        code: Int? = nil
    ) -> SnapshotErrorKind {
        let joined = descriptions.joined(separator: "\n")
        if joined.range(of: "kAXErrorServerNotFound", options: .caseInsensitive) != nil {
            return .appNotReady
        }
        if let domain, let code, domain == wdaErrorDomain, wdaTimeoutErrorCodes.contains(code) {
            return .timeout
        }
        if joined.range(of: "kAXErrorIPCTimeout", options: .caseInsensitive) != nil ||
            joined.range(of: "ipc timeout", options: .caseInsensitive) != nil ||
            joined.range(of: "timed out", options: .caseInsensitive) != nil
        {
            return .timeout
        }
        return .internalError
    }

    /// Resolves true display metrics in logical points and effective physical pixel scale without
    /// trusting compatibility-mode `XCTRunner.app` `UIWindowScene`/`UIScreen.bounds` (`320x480 pt`).
    ///
    /// Priority order for logical display dimensions:
    /// 1. Live `springboardSizePt` (paired with `nativeBoundsPx` aspect-validated scale for Display Zoom safety).
    /// 2. `cachedBaseline` previously resolved from SpringBoard.
    /// 3. `nativeBoundsPx / nativeScale` (physical hardware dimensions, immune to `XCTRunner.app` compatibility mode).
    /// Throws `.displayMetricsUnavailable` honestly when none of these reliable sources are available
    /// (never falls back to `UIScreen.main.bounds`, which reports bogus `320x480` in XCTRunner compatibility mode).
    public static func resolveDisplayMetrics(
        springboardSizePt: IosSizePt?,
        cachedBaseline: DisplayBaseline?,
        nativeBoundsPx: IosSizePt?,
        nativeScale: Double?,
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
                } else if let ns = validNativeScale {
                    effectiveScale = ns
                } else {
                    throw HelperCommandError(
                        code: .displayMetricsUnavailable,
                        message: "Display scale is unavailable from UIScreen."
                    )
                }
            } else if let ns = validNativeScale {
                effectiveScale = ns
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
        } else {
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable from SpringBoard and UIScreen nativeBounds."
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
