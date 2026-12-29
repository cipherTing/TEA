import Foundation

/// Closed error-code set shared between the iOS helper HTTP server and host provider.
public enum HelperErrorCode: String, Codable, Equatable, Sendable, CaseIterable {
    case badRequest = "bad_request"
    case invalidArgument = "invalid_argument"
    case setTextFailed = "set_text_failed"
    case keyFailed = "key_failed"
    case unsupportedKey = "unsupported_key"
    case displayMetricsUnavailable = "display_metrics_unavailable"
    case screenGeometryChanged = "screen_geometry_changed"
    case internalError = "internal"
    case invalidSelector = "invalid_selector"
    case elementNotFound = "element_not_found"
    case staleElement = "stale_element"
    case targetOccluded = "target_occluded"
    case screenshotFailed = "screenshot_failed"
    case clipboardFailed = "clipboard_failed"
    case deviceLocked = "device_locked"
    case appNotReady = "app_not_ready"
    case timeout = "timeout"

    /// Exhaustive HTTP status mapping for helper error responses.
    /// Never maps domain errors to `200` or `404` (reserved for unknown route / unreachable).
    public var httpStatusCode: Int {
        switch self {
        case .badRequest,
             .invalidArgument,
             .invalidSelector,
             .unsupportedKey:
            return 400
        case .timeout:
            return 408
        case .appNotReady,
             .staleElement,
             .deviceLocked,
             .elementNotFound,
             .targetOccluded,
             .setTextFailed,
             .keyFailed,
             .screenGeometryChanged:
            return 409
        case .internalError,
             .screenshotFailed,
             .displayMetricsUnavailable,
             .clipboardFailed:
            return 500
        }
    }
}

public struct HelperErrorInfo: Codable, Equatable, Sendable {
    public var code: HelperErrorCode
    public var message: String?

    public init(code: HelperErrorCode, message: String? = nil) {
        self.code = code
        self.message = message
    }
}

public struct HelperErrorResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var error: HelperErrorInfo

    public init(ok: Bool = false, error: HelperErrorInfo) {
        self.ok = ok
        self.error = error
    }
}

public struct HelperCommandError: Error, Equatable, Sendable {
    public var code: HelperErrorCode
    public var message: String

    public init(code: HelperErrorCode, message: String) {
        self.code = code
        self.message = message
    }
}

public enum MatchMode: String, Codable, Equatable, Sendable {
    case exact
    case contains
    case regex
}

// MARK: - Route Request DTOs

/// Request payload for `POST /click_element`.
public struct ElementActionRequest: Codable, Equatable, Sendable {
    public var ref: String
    public var duration_ms: Int?
    public var timeout_ms: Int?
    public var offset_x: Double?
    public var offset_y: Double?

    public init(
        ref: String,
        duration_ms: Int? = nil,
        timeout_ms: Int? = nil,
        offset_x: Double? = nil,
        offset_y: Double? = nil
    ) {
        self.ref = ref
        self.duration_ms = duration_ms
        self.timeout_ms = timeout_ms
        self.offset_x = offset_x
        self.offset_y = offset_y
    }

    public init(from decoder: Decoder) throws {
        try rejectConflictingTargetFields(decoder)
        let values = try decoder.container(keyedBy: CodingKeys.self)
        ref = try values.decode(String.self, forKey: .ref)
        duration_ms = try decodeOptionalClickDurationMs(from: values, forKey: .duration_ms)
        timeout_ms = try values.decodeIfPresent(Int.self, forKey: .timeout_ms)
        offset_x = try values.decodeIfPresent(Double.self, forKey: .offset_x)
        offset_y = try values.decodeIfPresent(Double.self, forKey: .offset_y)
    }

    public func validateTarget() throws {
        try validateRef(ref)
        if let d = duration_ms {
            _ = try PointerGesturePlanner.validateClickDurationMs(d)
        }
        if let ox = offset_x, !ox.isFinite {
            throw HelperCommandError(code: .invalidArgument, message: "offset_x must be a finite number.")
        }
        if let oy = offset_y, !oy.isFinite {
            throw HelperCommandError(code: .invalidArgument, message: "offset_y must be a finite number.")
        }
    }
}

private func decodeOptionalClickDurationMs<K: CodingKey>(
    from values: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> Int? {
    guard values.contains(key) else { return nil }
    let invalidMsg = "duration_ms must be an integer between \(PointerGesturePlanner.minClickDurationMs) and \(PointerGesturePlanner.maxClickDurationMs)."
    if (try? values.decodeNil(forKey: key)) == true {
        throw HelperCommandError(code: .invalidArgument, message: invalidMsg)
    }
    let parsed: Int
    do {
        parsed = try values.decode(Int.self, forKey: key)
    } catch {
        throw HelperCommandError(code: .invalidArgument, message: invalidMsg)
    }
    return try PointerGesturePlanner.validateClickDurationMs(parsed)
}

private func validateRef(_ ref: String) throws {
    guard !ref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw HelperCommandError(code: .invalidArgument, message: "ref must be a non-empty string.")
    }
}

// Codable normally ignores extra keys. Never dispatch a ref paired with conflicting targeting instructions.
private func rejectConflictingTargetFields(_ decoder: Decoder) throws {
    enum Field: String, CodingKey { case selector, include_system_ui }
    let fields = try decoder.container(keyedBy: Field.self)
    guard fields.allKeys.isEmpty else {
        throw HelperCommandError(code: .invalidArgument, message: "Element actions accept only a ref as the target.")
    }
}

public struct ResolveTargetRequest: Codable, Equatable, Sendable {
    public var ref: String

    public init(ref: String) {
        self.ref = ref
    }

    public init(from decoder: Decoder) throws {
        try rejectConflictingTargetFields(decoder)
        ref = try decoder.container(keyedBy: CodingKeys.self).decode(String.self, forKey: .ref)
    }

    public func validateTarget() throws {
        try validateRef(ref)
    }
}

public struct ClickScreenRequest: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var unit: String?
    public var description: String
    public var duration_ms: Int?
    public var expected_width: Int?
    public var expected_height: Int?

    public init(
        x: Double,
        y: Double,
        unit: String? = nil,
        description: String,
        duration_ms: Int? = nil,
        expected_width: Int? = nil,
        expected_height: Int? = nil
    ) {
        self.x = x
        self.y = y
        self.unit = unit
        self.description = description
        self.duration_ms = duration_ms
        self.expected_width = expected_width
        self.expected_height = expected_height
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        x = try values.decode(Double.self, forKey: .x)
        y = try values.decode(Double.self, forKey: .y)
        unit = try values.decodeIfPresent(String.self, forKey: .unit)
        description = try values.decode(String.self, forKey: .description)
        duration_ms = try decodeOptionalClickDurationMs(from: values, forKey: .duration_ms)
        expected_width = try values.decodeIfPresent(Int.self, forKey: .expected_width)
        expected_height = try values.decodeIfPresent(Int.self, forKey: .expected_height)
    }
}

public struct SwipeRequest: Codable, Equatable, Sendable {
    public var x1: Double
    public var y1: Double
    public var x2: Double
    public var y2: Double
    public var duration: Int?
    public var hold_end: Bool?
    public var hold_start_ms: Int?
    public var hold_end_ms: Int?

    public init(
        x1: Double,
        y1: Double,
        x2: Double,
        y2: Double,
        duration: Int? = nil,
        hold_end: Bool? = nil,
        hold_start_ms: Int? = nil,
        hold_end_ms: Int? = nil
    ) {
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
        self.duration = duration
        self.hold_end = hold_end
        self.hold_start_ms = hold_start_ms
        self.hold_end_ms = hold_end_ms
    }
}

public struct SetTextRequest: Codable, Equatable, Sendable {
    public var text: String

    public init(text: String) {
        self.text = text
    }
}

public struct KeyPressRequest: Codable, Equatable, Sendable {
    public var key: String
    public var count: Int?

    public init(key: String, count: Int? = nil) {
        self.key = key
        self.count = count
    }
}

public struct WaitTransientRequest: Codable, Equatable, Sendable {
    public var text: String
    public var match_mode: MatchMode?
    public var timeout_ms: Int?

    public init(text: String, match_mode: MatchMode? = nil, timeout_ms: Int? = nil) {
        self.text = text
        self.match_mode = match_mode
        self.timeout_ms = timeout_ms
    }
}

public struct SetClipboardRequest: Codable, Equatable, Sendable {
    public var text: String

    public init(text: String) {
        self.text = text
    }
}

public struct OpenUrlRequest: Codable, Equatable, Sendable {
    public var url: String

    public init(url: String) {
        self.url = url
    }
}

public struct TerminateAppRequest: Codable, Equatable, Sendable {
    public var app_id: String

    public init(app_id: String) {
        self.app_id = app_id
    }
}

// MARK: - Route Response DTOs

public struct SimpleResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var detail: String?
    public var warning: String?

    public init(ok: Bool = true, detail: String? = nil, warning: String? = nil) {
        self.ok = ok
        self.detail = detail
        self.warning = warning
    }
}

public struct PingResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var service: String
    public var width_pt: Double
    public var height_pt: Double
    public var scale: Double
    public var rotation: Int?
    public var now_epoch_ms: Int64?
    public let supportsClickElementDuration: Bool

    public init(
        ok: Bool = true,
        service: String = "tea-helper",
        width_pt: Double,
        height_pt: Double,
        scale: Double,
        rotation: Int? = nil,
        now_epoch_ms: Int64? = nil,
        supportsClickElementDuration: Bool = true
    ) {
        self.ok = ok
        self.service = service
        self.width_pt = width_pt
        self.height_pt = height_pt
        self.scale = scale
        self.rotation = rotation
        self.now_epoch_ms = now_epoch_ms
        self.supportsClickElementDuration = supportsClickElementDuration
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        ok = try values.decode(Bool.self, forKey: .ok)
        service = try values.decode(String.self, forKey: .service)
        width_pt = try values.decode(Double.self, forKey: .width_pt)
        height_pt = try values.decode(Double.self, forKey: .height_pt)
        scale = try values.decode(Double.self, forKey: .scale)
        rotation = try values.decodeIfPresent(Int.self, forKey: .rotation)
        now_epoch_ms = try values.decodeIfPresent(Int64.self, forKey: .now_epoch_ms)
        supportsClickElementDuration = try values.decodeIfPresent(Bool.self, forKey: .supportsClickElementDuration) ?? false
    }
}

public struct HelperEventDto: Codable, Equatable, Sendable {
    public var kind: String
    public var epoch_ms: Int64
    public var pkg: String?
    public var text: String

    public init(kind: String, epoch_ms: Int64, pkg: String? = nil, text: String = "") {
        self.kind = kind
        self.epoch_ms = epoch_ms
        self.pkg = pkg
        self.text = text
    }
}

public struct StateResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var now_epoch_ms: Int64
    public var keyboard_visible: Bool
    public var active_app: String?
    public var events: [HelperEventDto]
    public var locked: Bool?

    public init(
        ok: Bool = true,
        now_epoch_ms: Int64 = 0,
        keyboard_visible: Bool,
        active_app: String? = nil,
        events: [HelperEventDto] = [],
        locked: Bool? = nil
    ) {
        self.ok = ok
        self.now_epoch_ms = now_epoch_ms
        self.keyboard_visible = keyboard_visible
        self.active_app = active_app
        self.events = events
        self.locked = locked
    }
}

public struct AccessibilityReadinessResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var ready: Bool
    public var app: String?
    public var detail: String?

    public init(
        ok: Bool = true,
        ready: Bool,
        app: String? = nil,
        detail: String? = nil
    ) {
        self.ok = ok
        self.ready = ready
        self.app = app
        self.detail = detail
    }

    private enum CodingKeys: String, CodingKey {
        case ok, ready, app, detail
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(ok, forKey: .ok)
        try container.encode(ready, forKey: .ready)
        try container.encode(app, forKey: .app)
        try container.encodeIfPresent(detail, forKey: .detail)
    }
}

public struct TransientWaitResponse: Codable, Equatable, Sendable {
    public static let transientKindNotification = "notification"

    public var ok: Bool
    public var matched: Bool
    public var timed_out: Bool
    public var kind: String?
    public var text: String?
    public var elapsed_ms: Int64

    public init(
        ok: Bool = true,
        matched: Bool,
        timed_out: Bool,
        kind: String? = nil,
        text: String? = nil,
        elapsed_ms: Int64
    ) {
        self.ok = ok
        self.matched = matched
        self.timed_out = timed_out
        self.kind = kind
        self.text = text
        self.elapsed_ms = elapsed_ms
    }
}

public struct ResolveTargetResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var bounds: PixelBounds
    public var detail: String?

    public init(
        ok: Bool = true,
        bounds: PixelBounds,
        detail: String? = nil
    ) {
        self.ok = ok
        self.bounds = bounds
        self.detail = detail
    }
}

// MARK: - Internal Hierarchy & Geometry Models (non-wire)

public struct IosPointPt: Equatable, Sendable {
    public var x: Double
    public var y: Double

    public static let zero = IosPointPt(x: 0, y: 0)

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public var isFinite: Bool { x.isFinite && y.isFinite }
}

public struct IosSizePt: Equatable, Sendable {
    public var width: Double
    public var height: Double

    public static let zero = IosSizePt(width: 0, height: 0)

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }

    public var isFinite: Bool { width.isFinite && height.isFinite }
    public var isEmpty: Bool { !isFinite || width <= 0 || height <= 0 }
}

public struct IosRectPt: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public static let zero = IosRectPt(x: 0, y: 0, width: 0, height: 0)

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var isFinite: Bool { x.isFinite && y.isFinite && width.isFinite && height.isFinite }
    public var isEmpty: Bool { !isFinite || width <= 0 || height <= 0 }
}

/// Axis-aligned rectangle in physical screen pixels (`px`), also serialized directly by `ResolveTargetResponse`.
public struct PixelBounds: Codable, Equatable, Sendable {
    public var left: Int
    public var top: Int
    public var right: Int
    public var bottom: Int

    public static let empty = PixelBounds(left: 0, top: 0, right: 0, bottom: 0)

    public init(left: Int, top: Int, right: Int, bottom: Int) {
        self.left = left
        self.top = top
        self.right = right
        self.bottom = bottom
    }

    public var width: Int { right - left }
    public var height: Int { bottom - top }
    public var isEmpty: Bool { left >= right || top >= bottom }
    public var formatted: String { "[\(left),\(top)][\(right),\(bottom)]" }

    /// Integer center point clamped strictly within `[left, right) x [top, bottom)`.
    public var clampedCenterPx: (Int, Int) {
        let rawX = (left + right) / 2
        let rawY = (top + bottom) / 2
        let x = right > left ? min(max(rawX, left), right - 1) : left
        let y = bottom > top ? min(max(rawY, top), bottom - 1) : top
        return (x, y)
    }

    public func intersected(with other: PixelBounds) -> PixelBounds {
        if isEmpty || other.isEmpty { return .empty }
        let l = max(left, other.left)
        let t = max(top, other.top)
        let r = min(right, other.right)
        let b = min(bottom, other.bottom)
        return (l < r && t < b) ? PixelBounds(left: l, top: t, right: r, bottom: b) : .empty
    }

    public func intersects(_ other: PixelBounds) -> Bool {
        !intersected(with: other).isEmpty
    }

    public static func safeRoundedInt(_ value: Double) -> Int? {
        guard value.isFinite else { return nil }
        let rounded = value.rounded()
        let bound = Double(Int.max / 4)
        guard rounded >= -bound, rounded <= bound else { return nil }
        return Int(exactly: rounded)
    }

    public static func fromPt(_ rect: IosRectPt, scale: Double) -> PixelBounds {
        measured(rect, scale: scale) ?? .empty
    }

    // Preserve a measured point or line. Only an invalid measurement is unknown.
    static func measured(_ rect: IosRectPt, scale: Double) -> PixelBounds? {
        guard rect.isFinite, rect.width >= 0, rect.height >= 0, scale.isFinite, scale > 0,
              let l = safeRoundedInt(rect.x * scale),
              let t = safeRoundedInt(rect.y * scale),
              let r = safeRoundedInt((rect.x + rect.width) * scale),
              let b = safeRoundedInt((rect.y + rect.height) * scale)
        else { return nil }
        return PixelBounds(left: l, top: t, right: r, bottom: b)
    }
}

public enum IosWindowType: String, Equatable, Sendable {
    case app
    case system
    case other
}

public struct IosUiNode: Equatable, Sendable {
    public var elementType: String
    public var appId: String?
    public var label: String?
    public var title: String?
    public var value: String?
    public var placeholderValue: String?
    public var identifier: String?
    public var frame: IosRectPt
    public var isEnabled: Bool
    public var isSelected: Bool
    public var hasFocus: Bool
    public var isVisible: Bool
    public var traits: UInt64
    public var uid: String?
    public var ownerPid: Int32?
    public var windowContextID: Int64?
    public var isMainWindow: Bool
    public var children: [IosUiNode]

    public init(
        elementType: String,
        appId: String? = nil,
        label: String? = nil,
        title: String? = nil,
        value: String? = nil,
        placeholderValue: String? = nil,
        identifier: String? = nil,
        frame: IosRectPt,
        isEnabled: Bool = true,
        isSelected: Bool = false,
        hasFocus: Bool = false,
        isVisible: Bool = true,
        traits: UInt64 = 0,
        uid: String? = nil,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        isMainWindow: Bool = false,
        children: [IosUiNode] = []
    ) {
        self.elementType = elementType
        self.appId = appId
        self.label = label
        self.title = title
        self.value = value
        self.placeholderValue = placeholderValue
        self.identifier = identifier
        self.frame = frame
        self.isEnabled = isEnabled
        self.isSelected = isSelected
        self.hasFocus = hasFocus
        self.isVisible = isVisible
        self.traits = traits
        self.uid = uid
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.isMainWindow = isMainWindow
        self.children = children
    }
}

public struct IosWindowSnapshot: Equatable, Sendable {
    public var id: String?
    public var appId: String?
    public var type: IosWindowType
    public var layer: Int
    public var boundsPt: IosRectPt?
    public var focused: Bool
    public var isFiltered: Bool
    public var ownerPid: Int32?
    public var windowContextID: Int64?
    public var root: IosUiNode

    public init(
        id: String? = nil,
        appId: String? = nil,
        type: IosWindowType,
        layer: Int,
        boundsPt: IosRectPt? = nil,
        focused: Bool = false,
        isFiltered: Bool = false,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        root: IosUiNode
    ) {
        self.id = id
        self.appId = appId
        self.type = type
        self.layer = layer
        self.boundsPt = boundsPt
        self.focused = focused
        self.isFiltered = isFiltered
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.root = root
    }
}
