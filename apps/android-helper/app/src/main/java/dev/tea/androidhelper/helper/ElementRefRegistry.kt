package dev.tea.androidhelper.helper

import android.view.accessibility.AccessibilityNodeInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import java.text.Normalizer

/**
 * Deterministic 6-character lowercase base36 short ref hash (`@[0-9a-z]{6}`, extending
 * deterministically to 7–8 characters only on hash collision) using 64-bit FNV-1a.
 * Bit-for-bit aligned with iOS `TeaIosCore.ShortRefHash`.
 */
object ShortRefHash {
    const val BASE_LENGTH = 6
    const val MAX_LENGTH = 8

    private const val FNV_OFFSET_BASIS: ULong = 0xcbf29ce484222325uL
    private const val FNV_PRIME: ULong = 0x100000001b3uL
    private const val ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
    private const val BASE36: ULong = 36uL

    fun fnv1a64(raw: String): ULong {
        var h = FNV_OFFSET_BASIS
        for (b in raw.encodeToByteArray()) {
            h = (h xor (b.toUByte().toULong())) * FNV_PRIME
        }
        return h
    }

    fun encode(key: String, length: Int = BASE_LENGTH, salt: Int = 0): String {
        val clamped = length.coerceIn(BASE_LENGTH, MAX_LENGTH)
        val input = if (salt == 0) key else "$key#$salt"
        var value = fnv1a64(input)
        val chars = CharArray(clamped)
        for (i in clamped - 1 downTo 0) {
            chars[i] = ALPHABET[(value % BASE36).toInt()]
            value /= BASE36
        }
        return "@" + String(chars)
    }

    fun isValidRefFormat(ref: String): Boolean {
        val minLen = 1 + BASE_LENGTH
        val maxLen = 1 + MAX_LENGTH
        if (ref.length !in minLen..maxLen || ref[0] != '@') return false
        for (i in 1 until ref.length) {
            val ch = ref[i]
            val ok = (ch in '0'..'9') || (ch in 'a'..'z')
            if (!ok) return false
        }
        return true
    }
}

/**
 * Semantic identity snapshot (`S1a` strict symmetric equality, zero regex) used to catch
 * RecyclerView/ListView view recycling after `refresh()`.
 *
 * - Always compares `className`, `editable`, `resourceId`, and `label` (`contentDescription`)
 *   symmetrically (empty vs non-empty counts as mutated).
 * - Only skips `text` when `editable == true` (OS-native editable input property), because typing
 *   rewrites `node.text` directly while `className`/`resourceId`/`label` stay unchanged.
 */
data class NodeSemanticFingerprint(
    val className: String,
    val resourceId: String?,
    val text: String?,
    val label: String?,
    val editable: Boolean = false,
    val bounds: BoundsBox? = null,
) {
    val isAnonymousShell: Boolean
        get() = !editable &&
            normalizeIdentityText(resourceId).isEmpty() &&
            normalizeIdentityText(label).isEmpty() &&
            normalizeIdentityText(text).isEmpty()

    val summary: String
        get() {
            val shortClass = className.substringAfterLast('.').ifBlank { className }
            val parts = mutableListOf(shortClass)
            if (!text.isNullOrEmpty()) parts += "text=\"${text.replace("\"", "\\\"")}\""
            if (!label.isNullOrEmpty()) parts += "label=\"${label.replace("\"", "\\\"")}\""
            if (!resourceId.isNullOrEmpty()) parts += "id=\"$resourceId\""
            return parts.joinToString(" ")
        }

    companion object {
        private val WHITESPACE_RUN_REGEX = Regex("\\s+")

        internal fun normalizeIdentityText(value: String?): String {
            if (value.isNullOrEmpty()) return ""
            val nfc = Normalizer.normalize(value, Normalizer.Form.NFC)
            return WHITESPACE_RUN_REGEX.replace(nfc.trim(), " ")
        }

        fun hasMutatedIdentity(before: NodeSemanticFingerprint, after: NodeSemanticFingerprint): Boolean {
            if (before.className != after.className) return true
            if (before.editable != after.editable) return true
            if (normalizeIdentityText(before.resourceId) != normalizeIdentityText(after.resourceId)) return true
            if (normalizeIdentityText(before.label) != normalizeIdentityText(after.label)) return true
            if (!before.editable && normalizeIdentityText(before.text) != normalizeIdentityText(after.text)) {
                return true
            }
            return false
        }

        /**
         * Returns `true` when a non-editable anonymous shell (own `resourceId`, `label`, and `text`
         * all empty) has visibly relocated completely outside its snapshot bounds.
         */
        fun hasDisjointAnonymousBounds(before: NodeSemanticFingerprint, liveBounds: BoundsBox?): Boolean {
            if (!before.isAnonymousShell) return false
            val snapBounds = before.bounds ?: return false
            if (snapBounds.isEmpty || liveBounds == null || liveBounds.isEmpty) return false
            return !snapBounds.intersects(liveBounds)
        }
    }
}

data class StoredRefEntry<H>(
    val ref: String,
    val baseKey: String,
    val windowId: Int?,
    val handle: H,
    val fingerprint: NodeSemanticFingerprint,
)

/**
 * Session-scoped bounded LRU registry mapping component-bound `@<6-char base36>` refs
 * to live handles (on Android: `AccessibilityNodeInfo` copies whose `equals()` compares
 * AOSP `(mSourceNodeId, mWindowId)` with zero private reflection).
 */
class ElementRefRegistry<H : Any>(
    private val capacity: Int = DEFAULT_CAPACITY,
    private val handlesEqual: (H, H) -> Boolean,
    private val disposeHandle: (H) -> Unit,
) {
    private val entriesByRef = LinkedHashMap<String, StoredRefEntry<H>>(capacity + 16, 0.75f, true)
    private val refsByBaseKey = HashMap<String, MutableList<String>>()
    private val lock = Any()

    val count: Int
        get() = synchronized(lock) { entriesByRef.size }

    /**
     * Registers or updates a live handle for `(windowId, nodeHashCode)` and returns its
     * deterministic short ref (`@[0-9a-z]{6,8}`). Takes ownership of `handle` and disposes
     * any replaced/evicted handles via `disposeHandle`.
     */
    fun register(
        windowId: Int?,
        nodeHashCode: Int,
        handle: H,
        fingerprint: NodeSemanticFingerprint,
    ): String = synchronized(lock) {
        val baseKey = "${windowId ?: -1}:$nodeHashCode"
        val existingRefs = refsByBaseKey[baseKey]
        if (existingRefs != null) {
            for (existingRef in existingRefs) {
                val entry = entriesByRef[existingRef] ?: continue
                if (handlesEqual(entry.handle, handle)) {
                    if (entry.handle !== handle) {
                        disposeHandle(entry.handle)
                    }
                    entriesByRef[existingRef] = entry.copy(
                        handle = handle,
                        fingerprint = fingerprint,
                    )
                    return@synchronized existingRef
                }
            }
        }

        val ref = allocateRefLocked(baseKey)
        entriesByRef[ref] = StoredRefEntry(
            ref = ref,
            baseKey = baseKey,
            windowId = windowId,
            handle = handle,
            fingerprint = fingerprint,
        )
        refsByBaseKey.getOrPut(baseKey) { mutableListOf() }.add(ref)
        evictOverflowLocked()
        ref
    }

    /**
     * Atomically resolves `ref` and clones its handle under `lock` so callers own a private copy
     * that cannot be recycled concurrently by `/tree`, `remove()`, or `/landing`.
     */
    fun checkout(ref: String, cloneHandle: (H) -> H): StoredRefEntry<H> = synchronized(lock) {
        val entry = requireEntryLocked(ref)
        entry.copy(handle = cloneHandle(entry.handle))
    }

    fun requireEntry(ref: String): StoredRefEntry<H> = synchronized(lock) {
        requireEntryLocked(ref)
    }

    private fun requireEntryLocked(ref: String): StoredRefEntry<H> {
        if (!ShortRefHash.isValidRefFormat(ref)) {
            throw HelperCommandException(
                ErrorCode.INVALID_ARGUMENT,
                "Invalid element ref '$ref'. Expected 6–8 lowercase base36 chars prefixed with '@' (e.g. '@7k2mpq').",
            )
        }
        return entriesByRef[ref] ?: throw HelperCommandException(
            ErrorCode.STALE_ELEMENT,
            "Element ref '$ref' is stale or unknown (not in the current session ref cache).",
        )
    }

    fun remove(ref: String) = synchronized(lock) {
        val removed = entriesByRef.remove(ref) ?: return@synchronized
        detachBaseKeyLocked(removed.baseKey, ref)
        disposeHandle(removed.handle)
    }

    fun clear() = synchronized(lock) {
        val all = entriesByRef.values.toList()
        entriesByRef.clear()
        refsByBaseKey.clear()
        for (entry in all) {
            disposeHandle(entry.handle)
        }
    }

    private fun allocateRefLocked(baseKey: String): String {
        for (len in ShortRefHash.BASE_LENGTH..ShortRefHash.MAX_LENGTH) {
            val candidate = ShortRefHash.encode(baseKey, length = len)
            if (!entriesByRef.containsKey(candidate)) return candidate
        }
        var salt = 1
        while (true) {
            val candidate = ShortRefHash.encode(baseKey, length = ShortRefHash.MAX_LENGTH, salt = salt)
            if (!entriesByRef.containsKey(candidate)) return candidate
            salt++
        }
    }

    private fun evictOverflowLocked() {
        while (entriesByRef.size > capacity) {
            val oldest = entriesByRef.entries.iterator().next()
            val entry = oldest.value
            entriesByRef.remove(oldest.key)
            detachBaseKeyLocked(entry.baseKey, entry.ref)
            disposeHandle(entry.handle)
        }
    }

    private fun detachBaseKeyLocked(baseKey: String, ref: String) {
        val list = refsByBaseKey[baseKey] ?: return
        list.remove(ref)
        if (list.isEmpty()) refsByBaseKey.remove(baseKey)
    }

    companion object {
        const val DEFAULT_CAPACITY = 1024

        fun forAccessibilityNodes(capacity: Int = DEFAULT_CAPACITY): ElementRefRegistry<AccessibilityNodeInfo> =
            ElementRefRegistry(
                capacity = capacity,
                handlesEqual = { a, b -> a == b },
                disposeHandle = { node -> node.recycleCompat() },
            )
    }
}
