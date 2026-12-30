package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.annotation.TargetApi
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Point
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.view.Display
import android.view.Surface
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.ImageBytes
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** Physical display dimensions and rotation, matching the current orientation. */
data class DisplayGeometry(
    val width: Int,
    val height: Int,
    val rotation: Int,
)

/** Window-level metadata attached to top-level windows in multi-window or filtered dumps. */
internal data class WindowMeta(
    val type: String,
    val layer: Int,
    val bounds: BoundsBox?,
    val focused: Boolean,
    val id: String = "",
    val filtered: Boolean = false,
)

/** One window slot in a prepared tree dump (`root == null` when filtered out without child traversal). */
internal data class WindowDumpEntry(
    val meta: WindowMeta?,
    val root: UiNode?,
)

/** Snapshot of a node (or a window root), with clipped screen coordinates and visibility state. */
internal class UiNode(
    val packageName: String?,
    val fullClass: String,
    val text: String?,
    val contentDesc: String?,
    val resourceId: String?,
    val hint: String?,
    val inputType: Int,
    val checkable: Boolean,
    val checked: Boolean,
    val clickable: Boolean,
    val enabled: Boolean,
    val focusable: Boolean,
    val focused: Boolean,
    val longClickable: Boolean,
    val password: Boolean,
    val selected: Boolean,
    val bounds: BoundsBox,
    val clipped: Boolean,
    val clippedEdges: List<String> = emptyList(),
    val offscreen: Boolean = false,
    val offscreenDirection: String? = null,
    val visibleToUser: Boolean = true,
    val windowMeta: WindowMeta? = null,
    val sourceWindowId: Int? = null,
    val editable: Boolean = false,
    var sourceNodeCopy: AccessibilityNodeInfo? = null,
    var ref: String? = null,
) {
    val children: MutableList<UiNode> = mutableListOf()

    val hasText: Boolean
        get() = !text.isNullOrBlank() || !contentDesc.isNullOrBlank()

    val isInteractive: Boolean
        get() = clickable || focusable || longClickable

    val isEffectivelyOffscreen: Boolean
        get() = offscreen || (bounds.isEmpty && offscreenDirection != null)
}

/** Compact hierarchy snapshots over the active accessibility windows. */
object TreeDumper {
    /**
     * Tree line prefix format switch (A/B evaluation toggle; keep both branches until finalized):
     * - `true` (active): depth-number prefix (`d0 `, `d1 `, ...) with zero leading indentation spaces.
     * - `false` (legacy): 2-space indentation + `- ` (`- `, `  - `, ...).
     */
    internal const val USE_DEPTH_PREFIX_FORMAT = true

    private val WHITESPACE_REGEX = Regex("\\s+")

    private val screenshotExecutor: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "tea-screenshot-worker").apply { isDaemon = true }
        }

    fun dump(
        service: AccessibilityService,
        includeSystem: Boolean = false,
        includeInvisible: Boolean = false,
        windowFilter: Set<String>? = null,
        refRegistry: ElementRefRegistry<AccessibilityNodeInfo>? = null,
    ): String {
        val geometry = displayGeometry(service)
        val allWindows = try {
            service.windows
        } catch (_: Throwable) {
            emptyList()
        }
        val selectedWindows = selectWindowsForInspection(allWindows, includeSystem)
        val screen = Rect(0, 0, geometry.width, geometry.height)
        val entries = mutableListOf<WindowDumpEntry>()
        val collectCopies = refRegistry != null
        try {
            val rawMetas = ArrayList<WindowMeta>(selectedWindows.size)
            val screenBox = BoundsBox.fromRect(screen)
            val rawIds = ArrayList<Int>(selectedWindows.size)
            for (window in selectedWindows) {
                val raw = try {
                    val rect = Rect().also(window::getBoundsInScreen)
                    BoundsBox(rect.left, rect.top, rect.right, rect.bottom)
                } catch (_: RuntimeException) {
                    null
                }
                rawMetas.add(buildWindowMeta(window, measuredWindowBounds(raw, screenBox)))
                rawIds.add(window.id)
            }
            val assignedMetas = assignStableWindowIds(rawMetas, rawIds)
            for (index in selectedWindows.indices) {
                val window = selectedWindows[index]
                val meta = assignedMetas[index]
                if (!shouldExpandWindow(meta, windowFilter)) {
                    entries += WindowDumpEntry(meta = meta.copy(filtered = true), root = null)
                    continue
                }
                val root = try {
                    window.root
                } catch (_: Throwable) {
                    null
                } ?: continue
                try {
                    if (root.packageName == service.packageName) continue
                    val uiRoot = collectNode(
                        node = root,
                        viewport = NodeViewport(
                            root,
                            meta.bounds?.takeUnless { it.isEmpty }?.let { Rect(it.left, it.top, it.right, it.bottom) } ?: screen,
                        ),
                        includeInvisible = includeInvisible,
                        windowMeta = meta,
                        windowId = window.id,
                        collectNodeCopies = collectCopies,
                    )
                    entries += WindowDumpEntry(meta = meta, root = uiRoot)
                } finally {
                    root.recycleCompat()
                }
            }
        } finally {
            allWindows.forEach(AccessibilityWindowInfo::recycleCompat)
        }
        val finalEntries = try {
            if (entries.isNotEmpty()) {
                entries
            } else {
                val active = runCatching { service.rootInActiveWindow }.getOrNull()
                if (active == null) {
                    mutableListOf()
                } else {
                    try {
                        if (active.packageName != service.packageName) {
                            val uiRoot = collectNode(
                                node = active,
                                viewport = NodeViewport(active, screen),
                                includeInvisible = includeInvisible,
                                windowId = active.windowId.takeIf { it >= 0 },
                                collectNodeCopies = collectCopies,
                            )
                            mutableListOf(WindowDumpEntry(meta = null, root = uiRoot))
                        } else {
                            mutableListOf()
                        }
                    } finally {
                        active.recycleCompat()
                    }
                }
            }
        } catch (t: Throwable) {
            recycleRemainingCopies(entries)
            throw t
        }
        return try {
            renderPreparedWindowEntries(
                width = geometry.width,
                height = geometry.height,
                rotation = geometry.rotation,
                entries = finalEntries,
                includeInvisible = includeInvisible,
                forceWindowHeaders = windowFilter != null,
                refRegistry = refRegistry,
            )
        } finally {
            recycleRemainingCopies(finalEntries)
        }
    }

    internal fun renderPreparedTree(
        width: Int,
        height: Int,
        rotation: Int,
        roots: MutableList<UiNode>,
        includeInvisible: Boolean = false,
        forceWindowHeaders: Boolean = false,
    ): String = renderPreparedWindowEntries(
        width = width,
        height = height,
        rotation = rotation,
        entries = roots.map { root -> WindowDumpEntry(meta = root.windowMeta, root = root) },
        includeInvisible = includeInvisible,
        forceWindowHeaders = forceWindowHeaders,
    )

    internal fun renderPreparedWindowEntries(
        width: Int,
        height: Int,
        rotation: Int,
        entries: List<WindowDumpEntry>,
        includeInvisible: Boolean = false,
        forceWindowHeaders: Boolean = false,
        refRegistry: ElementRefRegistry<AccessibilityNodeInfo>? = null,
    ): String {
        val activeRoots = mutableListOf<UiNode>()
        for (entry in entries) {
            if (entry.meta?.filtered == true) continue
            val root = entry.root ?: continue
            hoistSemanticEmpty(root)
            activeRoots.add(root)
        }
        deduplicateWindowRoots(activeRoots)
        if (refRegistry != null) {
            assignComponentRefs(activeRoots, refRegistry)
        }
        val tags = computeTags(activeRoots)
        return formatCompactWindowEntries(
            width = width,
            height = height,
            rotation = rotation,
            entries = entries,
            tags = tags,
            includeInvisible = includeInvisible,
            forceWindowHeaders = forceWindowHeaders,
        )
    }

    private fun assignComponentRefs(
        roots: List<UiNode>,
        refRegistry: ElementRefRegistry<AccessibilityNodeInfo>,
    ) {
        fun visit(node: UiNode) {
            val copy = node.sourceNodeCopy
            if (copy != null && node.visibleToUser && !node.bounds.isEmpty && !node.isEffectivelyOffscreen) {
                node.sourceNodeCopy = null
                node.ref = refRegistry.register(
                    windowId = node.sourceWindowId,
                    nodeHashCode = copy.hashCode(),
                    handle = copy,
                    fingerprint = NodeSemanticFingerprint(
                        className = node.fullClass,
                        resourceId = node.resourceId,
                        text = node.text,
                        label = node.contentDesc,
                        editable = node.editable,
                        bounds = node.bounds,
                    ),
                )
            }
            for (child in node.children) {
                visit(child)
            }
        }
        for (root in roots) {
            visit(root)
        }
    }

    private fun recycleRemainingCopies(entries: List<WindowDumpEntry>) {
        fun recycleTree(node: UiNode) {
            node.sourceNodeCopy?.let {
                node.sourceNodeCopy = null
                it.recycleCompat()
            }
            for (child in node.children) {
                recycleTree(child)
            }
        }
        for (entry in entries) {
            entry.root?.let(::recycleTree)
        }
    }

    // ----- acquisition -----

    private fun collectNode(
        node: AccessibilityNodeInfo,
        viewport: NodeViewport,
        includeInvisible: Boolean,
        parentVisibleToUser: Boolean = true,
        windowMeta: WindowMeta? = null,
        windowId: Int? = null,
        collectNodeCopies: Boolean = false,
    ): UiNode {
        val effectiveVisibleToUser = parentVisibleToUser && node.isVisibleToUser
        val shouldCopy = collectNodeCopies && effectiveVisibleToUser && !viewport.offscreen && !viewport.bounds.isEmpty
        val nodeCopy = if (shouldCopy) {
            @Suppress("DEPRECATION")
            runCatching { AccessibilityNodeInfo.obtain(node) }.getOrNull()
        } else {
            null
        }
        val ui = toUiNode(
            node = node,
            viewport = viewport,
            windowMeta = windowMeta,
            visibleToUser = effectiveVisibleToUser,
            sourceWindowId = windowId?.takeIf { it >= 0 } ?: node.windowId.takeIf { it >= 0 },
            sourceNodeCopy = nodeCopy,
        )
        if (!includeInvisible && viewport.childInheritedOffscreen) {
            return ui
        }
        node.forEachChild(includeInvisible = includeInvisible) { child ->
            val childViewport = NodeViewport(
                node = child,
                clip = viewport.childClip,
                inheritedOffscreen = viewport.childInheritedOffscreen,
                inheritedOffscreenDirection = viewport.childInheritedOffscreenDirection,
            )
            ui.children.add(
                collectNode(
                    node = child,
                    viewport = childViewport,
                    includeInvisible = includeInvisible,
                    parentVisibleToUser = effectiveVisibleToUser,
                    windowId = windowId,
                    collectNodeCopies = collectNodeCopies,
                ),
            )
        }
        return ui
    }

    private fun toUiNode(
        node: AccessibilityNodeInfo,
        viewport: NodeViewport,
        windowMeta: WindowMeta? = null,
        visibleToUser: Boolean = node.isVisibleToUser,
        sourceWindowId: Int? = null,
        sourceNodeCopy: AccessibilityNodeInfo? = null,
    ): UiNode = UiNode(
        packageName = node.packageName?.toString(),
        fullClass = node.className?.toString().orEmpty().ifBlank { "android.view.View" },
        text = textValue(node),
        contentDesc = node.contentDescription?.toString()?.takeIf { it.isNotEmpty() },
        resourceId = node.viewIdResourceName,
        hint = node.hintText?.toString()?.takeIf { it.isNotEmpty() },
        inputType = node.inputType,
        checkable = node.isCheckable,
        checked = node.isCheckedCompat(),
        clickable = node.isClickable,
        enabled = node.isEnabled,
        focusable = node.isFocusable,
        focused = node.isFocused,
        longClickable = node.isLongClickable,
        password = node.isPassword,
        selected = node.isSelected,
        bounds = BoundsBox.fromRect(viewport.bounds),
        clipped = viewport.clipped,
        clippedEdges = viewport.clippedEdges,
        offscreen = viewport.offscreen,
        offscreenDirection = viewport.offscreenDirection,
        visibleToUser = visibleToUser,
        windowMeta = windowMeta,
        sourceWindowId = sourceWindowId,
        editable = node.isEditable,
        sourceNodeCopy = sourceNodeCopy,
    )

    internal fun buildWindowMeta(
        window: AccessibilityWindowInfo,
        bounds: BoundsBox?,
    ): WindowMeta {
        val type = when (window.type) {
            AccessibilityWindowInfo.TYPE_APPLICATION -> "app"
            AccessibilityWindowInfo.TYPE_INPUT_METHOD -> "ime"
            AccessibilityWindowInfo.TYPE_SYSTEM -> "system"
            AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER -> "split"
            else -> "other"
        }
        return WindowMeta(
            type = type,
            layer = window.layer,
            bounds = bounds,
            focused = window.isFocused || window.isActive,
        )
    }

    internal fun assignStableWindowIds(
        metas: List<WindowMeta>,
        rawWindowIds: List<Int>,
    ): List<WindowMeta> {
        val used = HashSet<String>(metas.size)
        return metas.mapIndexed { index, meta ->
            val rawId = rawWindowIds.getOrNull(index) ?: -1
            val base = if (rawId >= 0) "w$rawId" else "w_${meta.type}_${meta.layer}"
            var candidate = base
            var suffix = 2
            while (!used.add(candidate)) {
                candidate = "${base}_$suffix"
                suffix += 1
            }
            meta.copy(id = candidate)
        }
    }

    internal fun shouldExpandWindow(
        meta: WindowMeta,
        windowFilter: Set<String>?,
    ): Boolean {
        if (windowFilter == null) return true
        if (meta.type == "system" && meta.focused) return true
        return meta.id in windowFilter
    }

    // ----- pruning -----

    /** A structural wrapper with no semantic content, identifier, input hints, or state flags. */
    private fun hoistSemanticEmpty(node: UiNode) {
        val kept = mutableListOf<UiNode>()
        for (child in node.children) {
            hoistSemanticEmpty(child)
            if (isSemanticEmpty(child)) {
                child.sourceNodeCopy?.let {
                    child.sourceNodeCopy = null
                    it.recycleCompat()
                }
                kept.addAll(child.children)
            } else {
                kept.add(child)
            }
        }
        node.children.clear()
        node.children.addAll(kept)
    }

    internal fun isSemanticEmpty(node: UiNode): Boolean {
        if (node.hasText) return false
        if (node.isInteractive) return false
        if (!node.resourceId.isNullOrBlank()) return false
        if (!node.hint.isNullOrBlank()) return false
        if (node.inputType != 0) return false
        if (node.editable) return false
        if (node.checkable || node.checked) return false
        if (!node.enabled || node.focused || node.password || node.selected) return false
        val cls = node.fullClass.lowercase()
        if (cls.contains("image") || cls.contains("icon") || cls.contains("photo")) return false
        return true
    }

    private fun ghostKeyOrNull(node: UiNode): GhostNodeKey? = GhostNodeKey.from(
        windowId = null,
        className = node.fullClass,
        text = node.text,
        label = node.contentDesc,
        resourceId = node.resourceId,
        left = node.bounds.left,
        top = node.bounds.top,
        right = node.bounds.right,
        bottom = node.bounds.bottom,
        visibleToUser = node.visibleToUser,
    )

    private fun deduplicateWindowRoots(roots: MutableList<UiNode>) {
        // Deduplicate identical-bounds ghost nodes independently per window root so distinct
        // windows/layers never suppress each other.
        for (root in roots) {
            val seen = HashSet<GhostNodeKey>()
            ghostKeyOrNull(root)?.let(seen::add)
            deduplicateChildren(root, seen)
        }
    }

    private fun deduplicateChildren(parent: UiNode, seen: MutableSet<GhostNodeKey>) {
        val kept = mutableListOf<UiNode>()
        for (child in parent.children) {
            val key = ghostKeyOrNull(child)
            if (key != null && !seen.add(key)) {
                deduplicateChildren(child, seen)
                child.sourceNodeCopy?.let {
                    child.sourceNodeCopy = null
                    it.recycleCompat()
                }
                kept.addAll(child.children)
            } else {
                deduplicateChildren(child, seen)
                kept.add(child)
            }
        }
        parent.children.clear()
        parent.children.addAll(kept)
    }

    // ----- tags -----

    internal fun computeTags(roots: List<UiNode>, includeChildren: Boolean = true): Map<String, String> {
        val fulls = mutableSetOf<String>()
        fun visit(node: UiNode) {
            fulls.add(node.fullClass)
            if (includeChildren) {
                node.children.forEach(::visit)
            }
        }
        roots.forEach(::visit)
        val byShort = mutableMapOf<String, MutableSet<String>>()
        for (full in fulls) {
            byShort.getOrPut(shortClass(full)) { mutableSetOf() }.add(full)
        }
        val colliding = byShort.filterValues { it.size > 1 }.keys
        return fulls.associateWith { full ->
            if (shortClass(full) in colliding) full else shortClass(full)
        }
    }

    private fun shortClass(full: String): String = full.substringAfterLast('.').ifBlank { full }

    // ----- compact serialization -----

    internal fun formatCompactTree(
        width: Int,
        height: Int,
        rotation: Int,
        roots: List<UiNode>,
        tags: Map<String, String>,
        includeInvisible: Boolean = false,
        forceWindowHeaders: Boolean = false,
    ): String = formatCompactWindowEntries(
        width = width,
        height = height,
        rotation = rotation,
        entries = roots.map { WindowDumpEntry(meta = it.windowMeta, root = it) },
        tags = tags,
        includeInvisible = includeInvisible,
        forceWindowHeaders = forceWindowHeaders,
    )

    internal fun formatCompactWindowEntries(
        width: Int,
        height: Int,
        rotation: Int,
        entries: List<WindowDumpEntry>,
        tags: Map<String, String>,
        includeInvisible: Boolean = false,
        forceWindowHeaders: Boolean = false,
    ): String {
        val out = StringBuilder(1024)
        out.append('[').append(width).append('x').append(height)
            .append(" rotation=").append(rotation).append("]\n")
        val emitWindowHeaders = forceWindowHeaders ||
            (entries.size > 1 && entries.any { it.meta != null }) ||
            entries.any { it.meta?.filtered == true }
        if (emitWindowHeaders) {
            for (entry in entries) {
                val meta = entry.meta
                if (meta != null) {
                    writeWindowHeader(out, meta)
                    if (meta.filtered) continue
                }
                val root = entry.root ?: continue
                writeSiblingGroup(
                    out = out,
                    nodes = listOf(root),
                    depth = 0,
                    tags = tags,
                    parentPackage = null,
                    includeInvisible = includeInvisible,
                )
            }
        } else {
            writeSiblingGroup(
                out = out,
                nodes = entries.mapNotNull { it.root },
                depth = 0,
                tags = tags,
                parentPackage = null,
                includeInvisible = includeInvisible,
            )
        }
        return out.toString().trimEnd('\n')
    }

    private fun writeWindowHeader(out: StringBuilder, meta: WindowMeta) {
        out.append("[window")
        if (meta.id.isNotEmpty()) {
            out.append(" id=").append(meta.id)
        }
        out.append(" type=").append(meta.type)
            .append(" layer=").append(meta.layer)
        meta.bounds?.let { out.append(" bounds=").append(it) }
        if (meta.focused) out.append(" focused")
        if (meta.filtered) out.append(" filtered")
        out.append("]\n")
    }

    private fun hasAnyVisibleBounds(node: UiNode): Boolean {
        if (!node.visibleToUser) return false
        if (!node.bounds.isEmpty && !node.isEffectivelyOffscreen) return true
        return node.children.any(::hasAnyVisibleBounds)
    }

    private fun writeSiblingGroup(
        out: StringBuilder,
        nodes: List<UiNode>,
        depth: Int,
        tags: Map<String, String>,
        parentPackage: String?,
        includeInvisible: Boolean,
    ) {
        for (node in nodes) {
            if (!includeInvisible && !hasAnyVisibleBounds(node)) {
                continue
            }
            writeCompactNode(out, node, depth, tags, parentPackage, includeInvisible)
        }
    }

    private fun writeCompactNode(
        out: StringBuilder,
        node: UiNode,
        depth: Int,
        tags: Map<String, String>,
        parentPackage: String?,
        includeInvisible: Boolean,
        includeChildren: Boolean = true,
    ) {
        if (USE_DEPTH_PREFIX_FORMAT) {
            out.append('d').append(depth).append(' ')
        } else {
            // Legacy 2-space indented `- ` format (retained behind USE_DEPTH_PREFIX_FORMAT).
            repeat(depth) { out.append("  ") }
            out.append("- ")
        }
        if (!node.ref.isNullOrEmpty()) {
            out.append(node.ref).append(' ')
        }
        val tag = sanitizeTag(tags[node.fullClass] ?: shortClass(node.fullClass))
        out.append(tag)
        if (!node.packageName.isNullOrEmpty() && node.packageName != parentPackage) {
            appendQuotedAttr(out, "app-id", node.packageName)
        }
        appendQuotedAttr(out, "text", node.text)
        appendQuotedAttr(out, "label", node.contentDesc)
        appendQuotedAttr(out, "id", node.resourceId)
        appendQuotedAttr(out, "hint", node.hint)
        if (node.inputType != 0) {
            out.append(" input-type=").append(node.inputType)
        }
        appendFlag(out, "checkable", node.checkable)
        appendFlag(out, "checked", node.checked)
        appendFlag(out, "clickable", node.clickable)
        appendFlag(out, "disabled", !node.enabled)
        appendFlag(out, "focusable", node.focusable)
        appendFlag(out, "focused", node.focused)
        appendFlag(out, "long-clickable", node.longClickable)
        appendFlag(out, "password", node.password)
        appendFlag(out, "selected", node.selected)
        appendFlag(out, "invisible", !node.visibleToUser)
        val isOffscreen = node.isEffectivelyOffscreen
        if (isOffscreen) {
            val dir = node.offscreenDirection
            if (!dir.isNullOrEmpty()) {
                out.append(" offscreen=").append(dir)
            } else {
                out.append(" offscreen")
            }
        } else if (node.clippedEdges.isNotEmpty()) {
            out.append(" clipped=").append(node.clippedEdges.joinToString(","))
        } else {
            appendFlag(out, "clipped", node.clipped)
        }
        out.append(' ').append(node.bounds).append('\n')

        if (includeChildren && node.children.isNotEmpty()) {
            writeSiblingGroup(
                out = out,
                nodes = node.children,
                depth = depth + 1,
                tags = tags,
                parentPackage = node.packageName ?: parentPackage,
                includeInvisible = includeInvisible,
            )
        }
    }

    private fun appendQuotedAttr(out: StringBuilder, name: String, value: String?) {
        if (value.isNullOrEmpty()) return
        out.append(' ').append(name).append("=\"").append(escapeQuoted(value)).append('"')
    }

    private fun appendFlag(out: StringBuilder, name: String, active: Boolean) {
        if (active) out.append(' ').append(name)
    }

    private fun sanitizeTag(raw: String): String =
        raw.trim().replace(WHITESPACE_REGEX, "_").ifEmpty { "View" }

    internal fun escapeQuoted(value: String): String {
        val sb = StringBuilder(value.length)
        var offset = 0
        while (offset < value.length) {
            val cp = value.codePointAt(offset)
            when (cp) {
                '\\'.code -> sb.append("\\\\")
                '"'.code -> sb.append("\\\"")
                '\n'.code -> sb.append("\\n")
                '\r'.code -> sb.append("\\r")
                '\t'.code -> sb.append("\\t")
                else -> {
                    val printable = cp in 0x20..0xD7FF || cp in 0xE000..0xFFFD || cp in 0x10000..0x10FFFF
                    sb.appendCodePoint(if (printable) cp else '?'.code)
                }
            }
            offset += Character.charCount(cp)
        }
        return sb.toString()
    }

    internal fun resolveNodeText(rawText: CharSequence?, rangeCurrent: Float?): String? =
        (rangeCurrent?.toString() ?: rawText?.toString())?.takeIf { it.isNotEmpty() }

    internal fun textValue(node: AccessibilityNodeInfo): String? =
        resolveNodeText(node.text, node.rangeInfo?.current)

    internal fun displayGeometry(service: AccessibilityService): DisplayGeometry {
        val size = physicalDisplaySize(service)
        return DisplayGeometry(
            width = size.x,
            height = size.y,
            rotation = displayRotation(service),
        )
    }

    internal fun physicalDisplaySize(service: AccessibilityService): Point {
        val (w, h) = resolvePhysicalDisplaySize(sdkInt = Build.VERSION.SDK_INT) { api30Plus ->
            if (api30Plus) {
                val bounds = (service.getSystemService(Context.WINDOW_SERVICE) as? WindowManager)
                    ?.maximumWindowMetrics
                    ?.bounds
                bounds?.let { it.width() to it.height() }
            } else {
                val point = Point()
                @Suppress("DEPRECATION")
                displayOf(service)?.getRealSize(point)
                point.x to point.y
            }
        }
        return Point(w, h)
    }

    internal fun resolvePhysicalDisplaySize(
        sdkInt: Int = Build.VERSION.SDK_INT,
        readSize: (api30Plus: Boolean) -> Pair<Int, Int>?,
    ): Pair<Int, Int> {
        val dims = try {
            readSize(sdkInt >= Build.VERSION_CODES.R)
        } catch (t: Throwable) {
            throw HelperCommandException(
                ErrorCode.DISPLAY_METRICS_UNAVAILABLE,
                "Could not read physical display dimensions: ${t.message ?: t::class.simpleName}.",
                t,
            )
        }
        if (dims == null || dims.first <= 0 || dims.second <= 0) {
            throw HelperCommandException(
                ErrorCode.DISPLAY_METRICS_UNAVAILABLE,
                "Physical display dimensions unavailable.",
            )
        }
        return dims
    }

    internal fun surfaceRotationToDegrees(surfaceRotation: Int): Int = when (surfaceRotation) {
        Surface.ROTATION_90 -> 90
        Surface.ROTATION_180 -> 180
        Surface.ROTATION_270 -> 270
        else -> 0
    }

    internal fun displayRotation(service: AccessibilityService): Int =
        surfaceRotationToDegrees(displayOf(service)?.rotation ?: Surface.ROTATION_0)

    private fun displayOf(service: AccessibilityService): Display? = try {
        (service.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager)
            ?.getDisplay(Display.DEFAULT_DISPLAY)
    } catch (_: Throwable) {
        null
    }

    /** Full-display screenshot; quality compression keeps the original pixel dimensions. */
    fun screenshotImage(
        service: AccessibilityService,
        quality: Int = 82,
        timeoutMs: Long = 5000,
    ): ImageBytes? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw HelperCommandException(
                ErrorCode.SCREENSHOT_UNSUPPORTED,
                "Accessibility screenshot requires Android 11 (API 30)+.",
            )
        }
        return capture(timeoutMs, quality) { callback ->
            service.takeScreenshot(Display.DEFAULT_DISPLAY, screenshotExecutor, callback)
        }
    }

    @TargetApi(Build.VERSION_CODES.R)
    private fun capture(
        timeoutMs: Long,
        quality: Int,
        start: (AccessibilityService.TakeScreenshotCallback) -> Unit,
    ): ImageBytes? {
        val latch = CountDownLatch(1)
        val active = AtomicBoolean(true)
        val deadline = android.os.SystemClock.uptimeMillis() + timeoutMs
        val result = AtomicReference<ImageBytes?>(null)
        try {
            start(object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                    try {
                        if (active.get()) result.set(encode(screenshot, quality))
                    } finally {
                        screenshot.hardwareBuffer.close()
                        latch.countDown()
                    }
                }

                override fun onFailure(errorCode: Int) {
                    if (errorCode == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT &&
                        active.get() && android.os.SystemClock.uptimeMillis() + 100 < deadline
                    ) {
                        try {
                            screenshotExecutor.schedule({
                                if (active.get()) {
                                    try {
                                        start(this)
                                    } catch (_: Throwable) {
                                        latch.countDown()
                                    }
                                }
                            }, 100L, TimeUnit.MILLISECONDS)
                            return
                        } catch (_: Throwable) {
                            // Fall through to countdown if scheduling fails.
                        }
                    }
                    latch.countDown()
                }
            })
        } catch (_: Throwable) {
            return null
        }
        return try {
            if (latch.await(timeoutMs, TimeUnit.MILLISECONDS)) result.get() else null
        } finally {
            active.set(false)
        }
    }

    @TargetApi(Build.VERSION_CODES.R)
    private fun encode(result: AccessibilityService.ScreenshotResult, quality: Int): ImageBytes? {
        val hwBitmap = Bitmap.wrapHardwareBuffer(result.hardwareBuffer, result.colorSpace) ?: return null
        val bitmap = try {
            hwBitmap.copy(Bitmap.Config.ARGB_8888, false)
        } finally {
            hwBitmap.recycle()
        } ?: return null
        return try {
            val out = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(1, 100), out)
            ImageBytes(
                bytes = out.toByteArray(),
                width = bitmap.width,
                height = bitmap.height,
                format = "jpeg",
            )
        } finally {
            bitmap.recycle()
        }
    }
}
