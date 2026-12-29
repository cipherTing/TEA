import Foundation

/// Deterministic 6-character lowercase base36 short ref hash (`@[0-9a-z]{6}`, extending
/// deterministically to 7–8 characters only on hash collision) derived from a component's
/// underlying accessibility UID via 64-bit FNV-1a.
public enum ShortRefHash {
    public static let baseLength = 6
    public static let maxLength = 8

    private static let fnvOffsetBasis: UInt64 = 0xcbf29ce484222325
    private static let fnvPrime: UInt64 = 0x100000001b3
    private static let alphabet: [UInt8] = Array("0123456789abcdefghijklmnopqrstuvwxyz".utf8)
    private static let base36: UInt64 = 36

    public static func fnv1a64(_ raw: String) -> UInt64 {
        var h = fnvOffsetBasis
        for byte in raw.utf8 {
            h ^= UInt64(byte)
            h = h &* fnvPrime
        }
        return h
    }

    /// Encodes a component UID into a deterministic `@<base36>` token of `length` (6..8) characters.
    public static func encode(uid: String, length: Int = baseLength, salt: Int = 0) -> String {
        let clampedLen = min(maxLength, max(baseLength, length))
        let input = salt == 0 ? uid : "\(uid)#\(salt)"
        var value = fnv1a64(input)
        var chars = [UInt8](repeating: 0x30, count: clampedLen)
        for i in stride(from: clampedLen - 1, through: 0, by: -1) {
            chars[i] = alphabet[Int(value % base36)]
            value /= base36
        }
        return "@" + String(decoding: chars, as: UTF8.self)
    }

    /// Assigns deterministic traversal-order-independent short refs to a set of UIDs,
    /// reusing any existing session-level mappings in `existingUidToRef` and avoiding
    /// collisions against `occupiedRefToUid`.
    public static func assignRefs(
        for uids: [String],
        existingUidToRef: [String: String] = [:],
        occupiedRefToUid: [String: String] = [:]
    ) -> [String: String] {
        var result: [String: String] = [:]
        result.reserveCapacity(uids.count)
        var usedRefToUid = occupiedRefToUid

        // Sort distinct UIDs lexicographically so even theoretical 6-char hash collisions
        // resolve deterministically without ever depending on tree traversal order.
        let uniqueSorted = Array(Set(uids)).sorted()
        for uid in uniqueSorted {
            if let existing = existingUidToRef[uid] {
                result[uid] = existing
                usedRefToUid[existing] = uid
                continue
            }
            var chosen: String?
            for len in baseLength...maxLength {
                let candidate = encode(uid: uid, length: len)
                if let owner = usedRefToUid[candidate], owner != uid {
                    continue
                }
                chosen = candidate
                break
            }
            if chosen == nil {
                var salt = 1
                while true {
                    let candidate = encode(uid: uid, length: maxLength, salt: salt)
                    if let owner = usedRefToUid[candidate], owner != uid {
                        salt += 1
                        continue
                    }
                    chosen = candidate
                    break
                }
            }
            let ref = chosen!
            result[uid] = ref
            usedRefToUid[ref] = uid
        }
        return result
    }
}

/// Snapshot metadata for an emitted `@<hash>` short ref bound to a live component UID.
public struct RefEntry: Equatable, Sendable {
    public let ref: String
    public let uid: String
    public let normalizedType: String
    public let text: String?
    public let label: String?
    public let rawLabel: String?
    public let identifier: String?
    public let value: String?
    public let ownerPid: Int32?
    public let windowContextID: Int64?
    public let appId: String?
    public let snapshotBoundsPx: PixelBounds?

    public init(
        ref: String,
        uid: String,
        normalizedType: String,
        text: String? = nil,
        label: String? = nil,
        rawLabel: String? = nil,
        identifier: String? = nil,
        value: String? = nil,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        appId: String? = nil,
        snapshotBoundsPx: PixelBounds? = nil
    ) {
        self.ref = ref
        self.uid = uid
        self.normalizedType = normalizedType
        self.text = text
        self.label = label
        self.rawLabel = rawLabel
        self.identifier = identifier
        self.value = value
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.appId = appId
        self.snapshotBoundsPx = snapshotBoundsPx
    }

    /// Concise identity summary for factual stale-element and action diagnostics.
    public var summary: String {
        var bits: [String] = [normalizedType]
        if let text, !text.isEmpty {
            bits.append("text=\"\(CompactTreeFormatter.escapeQuoted(text))\"")
        }
        if let label, !label.isEmpty {
            bits.append("label=\"\(CompactTreeFormatter.escapeQuoted(label))\"")
        }
        if let identifier, !identifier.isEmpty {
            bits.append("id=\"\(CompactTreeFormatter.escapeQuoted(identifier))\"")
        }
        return bits.joined(separator: " ")
    }

    /// OS-native editable input element types whose `label` may change while focusing/typing.
    public static let editableElementTypes: Set<String> = [
        "TextField",
        "SecureTextField",
        "SearchField",
        "TextView",
    ]

    /// Returns `true` when the live element probe indicates this cached handle no longer refers
    /// to the same logical UI component (`S1a` strict symmetric equality, zero regex):
    /// - `elementType` must match exactly;
    /// - normalized `identifier` must match symmetrically (empty vs non-empty counts as mutated);
    /// - for non-editable elements, normalized `label` (Unicode NFC + whitespace collapse) must
    ///   match symmetrically; editable input types skip `label` while still checking `type`/`id`.
    public func hasMutatedIdentity(
        liveType: String?,
        liveLabel: String?,
        liveIdentifier: String?
    ) -> Bool {
        if let rawType = CompactTreeFormatter.nonBlank(liveType) {
            let normLiveType = CompactTreeFormatter.normalizeElementType(rawType)
            if normLiveType != normalizedType {
                return true
            }
        }
        let oldId = CompactTreeFormatter.normalizeIdentifier(identifier) ?? ""
        let newId = CompactTreeFormatter.normalizeIdentifier(liveIdentifier) ?? ""
        if oldId != newId {
            return true
        }
        if !Self.editableElementTypes.contains(normalizedType) {
            if Self.normalizeIdentityText(rawLabel) != Self.normalizeIdentityText(liveLabel) {
                return true
            }
        }
        return false
    }

    /// Returns `true` when this ref represents a non-editable node with no own semantic
    /// identity (`id`, `label`, `rawLabel`, and `text` all empty).
    public var isAnonymousShell: Bool {
        guard !Self.editableElementTypes.contains(normalizedType) else { return false }
        return CompactTreeFormatter.normalizeIdentifier(identifier) == nil
            && Self.normalizeIdentityText(rawLabel).isEmpty
            && Self.normalizeIdentityText(label).isEmpty
            && Self.normalizeIdentityText(text).isEmpty
    }

    /// Returns `true` when a non-editable anonymous shell has visibly relocated completely
    /// outside its snapshot bounds (`!snapshotBoundsPx.intersects(liveBoundsPx)`).
    public func hasDisjointAnonymousBounds(liveBoundsPx: PixelBounds?) -> Bool {
        guard isAnonymousShell,
              let snapBounds = snapshotBoundsPx, !snapBounds.isEmpty,
              let liveBounds = liveBoundsPx, !liveBounds.isEmpty
        else { return false }
        return !snapBounds.intersects(liveBounds)
    }

    /// Visibility and hit testing affect the current action only, not the binding.
    public func invalidationError(
        for probe: ElementProbeResult,
        liveBoundsPx: PixelBounds? = nil
    ) -> HelperCommandError? {
        guard probe.isValid else {
            return HelperCommandError(
                code: .staleElement,
                message: "Element '\(ref)' (\(summary)) is no longer present in the current UI."
            )
        }
        if hasMutatedIdentity(
            liveType: probe.normalizedType,
            liveLabel: probe.label,
            liveIdentifier: probe.identifier
        ) {
            let nowSummary = liveIdentitySummary(
                liveType: probe.normalizedType,
                liveLabel: probe.label,
                liveIdentifier: probe.identifier
            )
            return HelperCommandError(
                code: .staleElement,
                message: "Element '\(ref)' identity changed in place (was: \(summary); now: \(nowSummary))."
            )
        }
        if hasDisjointAnonymousBounds(liveBoundsPx: liveBoundsPx),
           let snapBounds = snapshotBoundsPx,
           let liveBounds = liveBoundsPx
        {
            return HelperCommandError(
                code: .staleElement,
                message: "Element '\(ref)' (\(summary)) moved outside its snapshot bounds (was: \(snapBounds.formatted); now: \(liveBounds.formatted))."
            )
        }
        return nil
    }

    /// Concise identity summary for a live probe result used in `stale_element` diagnostics.
    public func liveIdentitySummary(
        liveType: String?,
        liveLabel: String?,
        liveIdentifier: String?
    ) -> String {
        let typeText: String
        if let rawType = CompactTreeFormatter.nonBlank(liveType) {
            typeText = CompactTreeFormatter.normalizeElementType(rawType)
        } else {
            typeText = normalizedType
        }
        var bits: [String] = [typeText]
        if let newLabel = CompactTreeFormatter.nonBlank(liveLabel) {
            bits.append("label=\"\(CompactTreeFormatter.escapeQuoted(newLabel))\"")
        }
        if let newId = CompactTreeFormatter.normalizeIdentifier(liveIdentifier) {
            bits.append("id=\"\(CompactTreeFormatter.escapeQuoted(newId))\"")
        }
        return bits.joined(separator: " ")
    }

    private static func normalizeIdentityText(_ raw: String?) -> String {
        guard let raw, !raw.isEmpty else { return "" }
        let nfc = raw.precomposedStringWithCanonicalMapping
        let parts = nfc.split(whereSeparator: { $0.isWhitespace })
        return parts.joined(separator: " ")
    }
}

/// Pure-Swift session-scoped bounded LRU registry mapping component-bound `@<6-char base36>`
/// short refs to `RefEntry` metadata (paired with Runner-side live `axElement` handles keyed by `uid`).
public final class ElementRefRegistry {
    public static let defaultCapacity = 1024

    public let capacity: Int
    private var refs: [String: RefEntry] = [:]
    private var uidToRef: [String: String] = [:]
    private var lruOrder: [String] = [] // oldest at index 0, newest at end (stores refs)
    private var includeSystem: Bool = false

    public init(capacity: Int = defaultCapacity) {
        self.capacity = max(16, capacity)
    }

    public var count: Int { refs.count }
    public var includesSystemWindows: Bool { includeSystem }

    /// Snapshot of current `uid -> ref` bindings for deterministic reuse across `GET /tree` calls.
    public var existingUidToRef: [String: String] { uidToRef }

    /// Snapshot of current `ref -> uid` bindings for collision avoidance across `GET /tree` calls.
    public var occupiedRefToUid: [String: String] {
        var map: [String: String] = [:]
        map.reserveCapacity(refs.count)
        for (ref, entry) in refs {
            map[ref] = entry.uid
        }
        return map
    }

    /// All currently retained UIDs after LRU pruning (used by Runner to prune `liveAxElements`).
    public var activeUids: Set<String> { Set(uidToRef.keys) }

    /// Replaces the entire registry (convenience for isolated tests; production uses `upsert`).
    public func replace(with newRefs: [String: RefEntry], includeSystem: Bool = false) {
        clear()
        _ = upsert(newRefs, includeSystem: includeSystem)
    }

    /// Upserts entries from a `GET /tree` pass into the session LRU without wiping live refs from
    /// other windows (e.g. under `windows` filter). Returns any evicted UIDs so the Runner can
    /// release their retained `axElement` handles.
    @discardableResult
    public func upsert(_ newRefs: [String: RefEntry], includeSystem: Bool = false) -> [String] {
        self.includeSystem = includeSystem
        var evictedUids: [String] = []

        for ref in newRefs.keys.sorted() {
            guard let entry = newRefs[ref] else { continue }
            if let oldRef = uidToRef[entry.uid], oldRef != ref {
                refs.removeValue(forKey: oldRef)
                removeFromOrder(oldRef)
            }
            if let prevOwner = refs[ref], prevOwner.uid != entry.uid {
                uidToRef.removeValue(forKey: prevOwner.uid)
                evictedUids.append(prevOwner.uid)
            }
            refs[ref] = entry
            uidToRef[entry.uid] = ref
            touchOrder(ref)
        }

        while lruOrder.count > capacity {
            let oldestRef = lruOrder.removeFirst()
            if let removed = refs.removeValue(forKey: oldestRef) {
                if uidToRef[removed.uid] == oldestRef {
                    uidToRef.removeValue(forKey: removed.uid)
                }
                evictedUids.append(removed.uid)
            }
        }
        return evictedUids
    }

    /// Evicts a single ref (e.g. after live AX probe confirms the element is no longer valid).
    @discardableResult
    public func remove(ref: String) -> RefEntry? {
        guard let removed = refs.removeValue(forKey: ref) else { return nil }
        if uidToRef[removed.uid] == ref {
            uidToRef.removeValue(forKey: removed.uid)
        }
        removeFromOrder(ref)
        return removed
    }

    public func clear() {
        refs.removeAll()
        uidToRef.removeAll()
        lruOrder.removeAll()
        includeSystem = false
    }

    /// Inspect a binding without marking it as used.
    public func entry(for ref: String) -> RefEntry? {
        refs[ref]
    }

    /// Single-point validation + lookup used by `/resolve_target` and `/click_element`.
    public func requireEntry(for ref: String) throws -> RefEntry {
        guard Self.isValidRefFormat(ref) else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "Invalid element ref '\(ref)'. Expected 6–8 lowercase base36 chars prefixed with '@' (e.g. '@7k2mpq')."
            )
        }
        guard let entry = refs[ref] else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Element ref '\(ref)' is stale or unknown (not in the current session ref cache)."
            )
        }
        touchOrder(ref)
        return entry
    }

    /// Validates strict component short-hash ref syntax: `^@[0-9a-z]{6,8}$`.
    public static func isValidRefFormat(_ ref: String) -> Bool {
        let bytes = Array(ref.utf8)
        let minLen = 1 + ShortRefHash.baseLength
        let maxLen = 1 + ShortRefHash.maxLength
        guard bytes.count >= minLen, bytes.count <= maxLen, bytes[0] == 0x40 else { return false } // "@"
        for byte in bytes.dropFirst(1) {
            let isDigit = byte >= 0x30 && byte <= 0x39 // '0'...'9'
            let isLower = byte >= 0x61 && byte <= 0x7A // 'a'...'z'
            guard isDigit || isLower else { return false }
        }
        return true
    }

    private func touchOrder(_ ref: String) {
        removeFromOrder(ref)
        lruOrder.append(ref)
    }

    private func removeFromOrder(_ ref: String) {
        if let idx = lruOrder.firstIndex(of: ref) {
            lruOrder.remove(at: idx)
        }
    }
}
