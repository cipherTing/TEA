package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.MatchMode
import java.util.regex.PatternSyntaxException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

internal data class ElementMatch(
    val node: AccessibilityNodeInfo,
    val viewport: NodeViewport,
    val windowId: Int? = null,
    val windowLayer: Int? = null,
    val windowIsInputMethod: Boolean = false,
) {
    val bounds: Rect get() = viewport.bounds

    fun dispose() {
        node.recycleCompat()
    }
}

internal data class SelectedElement(
    val match: ElementMatch,
    val windowSnapshots: List<WindowSnapshot> = emptyList(),
    val screenWidth: Int = 0,
    val screenHeight: Int = 0,
) {
    fun dispose() {
        match.dispose()
    }
}

internal object AccessibilityActions {
    internal const val DEFAULT_CLICK_TIMEOUT_MS = 0L
    internal const val MAX_CLICK_TIMEOUT_MS = 500L
    internal const val DEFAULT_TAP_DURATION_MS = 60L
    internal const val MIN_CLICK_DURATION_MS = 40L
    internal const val MAX_CLICK_DURATION_MS = 10_000L

    internal fun validateClickDurationMs(requested: Long?): Long {
        if (requested == null) return DEFAULT_TAP_DURATION_MS
        if (requested !in MIN_CLICK_DURATION_MS..MAX_CLICK_DURATION_MS) {
            throw HelperCommandException(
                ErrorCode.INVALID_ARGUMENT,
                "duration_ms must be an integer between $MIN_CLICK_DURATION_MS and $MAX_CLICK_DURATION_MS.",
            )
        }
        return requested
    }

    private fun snapshotWindows(
        windows: List<AccessibilityWindowInfo>,
    ): List<WindowSnapshot> {
        val snapshots = ArrayList<WindowSnapshot>(windows.size)
        val rect = Rect()
        for (win in windows) {
            win.getBoundsInScreen(rect)
            val isA11yOverlay = win.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY
            val isSystem = win.type == AccessibilityWindowInfo.TYPE_SYSTEM
            val isFocusedOrActive = win.isFocused || win.isActive
            val pkg = if (!isA11yOverlay && (!isSystem || isFocusedOrActive)) {
                windowPackage(win)
            } else {
                null
            }
            snapshots.add(
                WindowSnapshot(
                    id = win.id,
                    layer = win.layer,
                    bounds = BoundsBox(rect.left, rect.top, rect.right, rect.bottom),
                    isInputMethod = win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD,
                    isSystemWindow = isSystem,
                    isAccessibilityOverlay = isA11yOverlay,
                    isFocusedOrActive = isFocusedOrActive,
                    title = if (!isA11yOverlay) win.title?.toString() else null,
                    packageName = pkg,
                ),
            )
        }
        return snapshots
    }

    /**
     * Single-element O(1) live probe for a component short ref (`@<6-char base36>`):
     * refreshes the cached `AccessibilityNodeInfo`, verifies visibility and RecyclerView
     * anti-reuse semantic identity, and clips bounds against live display + window geometry.
     */
    internal suspend fun resolveRefForActionWithTimeout(
        service: AccessibilityService,
        refRegistry: ElementRefRegistry<AccessibilityNodeInfo>,
        ref: String,
        timeoutMs: Long,
    ): Pair<SelectedElement, String> {
        val budgetMs = timeoutMs.coerceAtLeast(0L)
        if (budgetMs == 0L) {
            return resolveRefForAction(service, refRegistry, ref, evictOnTransientMiss = true)
        }
        val deadlineNs = System.nanoTime() + budgetMs * 1_000_000L
        while (true) {
            try {
                return resolveRefForAction(
                    service = service,
                    refRegistry = refRegistry,
                    ref = ref,
                    evictOnTransientMiss = false,
                )
            } catch (err: HelperCommandException) {
                val msg = err.message.orEmpty()
                val isTransient = err.code == ErrorCode.STALE_ELEMENT &&
                    (msg.contains("no longer present or visible") || msg.contains("no visible on-screen area"))
                if (!isTransient) throw err
                if (!awaitRefRetry(deadlineNs)) {
                    refRegistry.remove(ref)
                    throw err
                }
            }
        }
    }

    internal suspend fun awaitRefRetry(
        deadlineNs: Long,
        now: () -> Long = System::nanoTime,
        sleep: suspend (Long) -> Unit = { delay(it) },
    ): Boolean {
        val remainingNs = deadlineNs - now()
        if (remainingNs <= 0L) return false
        sleep(minOf(100L, (remainingNs + 999_999L) / 1_000_000L))
        return now() < deadlineNs
    }

    internal fun resolveRefForAction(
        service: AccessibilityService,
        refRegistry: ElementRefRegistry<AccessibilityNodeInfo>,
        ref: String,
        evictOnTransientMiss: Boolean = true,
    ): Pair<SelectedElement, String> {
        val entry = refRegistry.checkout(ref) { node ->
            @Suppress("DEPRECATION")
            AccessibilityNodeInfo.obtain(node)
        }
        val privateCopy = entry.handle
        var transferred = false
        try {
            val refreshed = runCatching { privateCopy.refresh() }.getOrDefault(false)
            if (!refreshed || !privateCopy.isVisibleToUser) {
                if (evictOnTransientMiss) refRegistry.remove(ref)
                throw HelperCommandException(
                    ErrorCode.STALE_ELEMENT,
                    "Element '$ref' (${entry.fingerprint.summary}) is no longer present or visible in the current UI.",
                )
            }
            val currentFp = NodeSemanticFingerprint(
                className = privateCopy.className?.toString().orEmpty().ifBlank { "android.view.View" },
                resourceId = privateCopy.viewIdResourceName,
                text = TreeDumper.textValue(privateCopy),
                label = privateCopy.contentDescription?.toString()?.takeIf { it.isNotEmpty() },
                editable = privateCopy.isEditable,
            )
            if (NodeSemanticFingerprint.hasMutatedIdentity(entry.fingerprint, currentFp)) {
                refRegistry.remove(ref)
                throw HelperCommandException(
                    ErrorCode.STALE_ELEMENT,
                    "Element '$ref' (${entry.fingerprint.summary}) changed identity to ${currentFp.summary} (recycled or replaced).",
                )
            }

            val size = TreeDumper.physicalDisplaySize(service)
            val screen = Rect(0, 0, size.x, size.y)
            val windows = runCatching { service.windows }.getOrDefault(emptyList())
            val snapshots: List<WindowSnapshot>
            var targetWindowClip = screen
            var targetWindowLayer: Int? = null
            var targetWindowIsIme = false
            val targetWindowId = entry.windowId?.takeIf { it >= 0 } ?: privateCopy.windowId.takeIf { it >= 0 }
            try {
                snapshots = if (windows.isNotEmpty()) snapshotWindows(windows) else emptyList()
                if (targetWindowId != null) {
                    val matchedWin = windows.firstOrNull { it.id == targetWindowId }
                    if (matchedWin != null) {
                        val winRect = Rect()
                        matchedWin.getBoundsInScreen(winRect)
                        if (!winRect.isEmpty) {
                            val intersected = Rect(winRect)
                            if (intersected.intersect(screen)) {
                                targetWindowClip = intersected
                            }
                        }
                        targetWindowLayer = matchedWin.layer
                        targetWindowIsIme = matchedWin.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD
                    }
                }
            } finally {
                windows.forEach(AccessibilityWindowInfo::recycleCompat)
            }

            val viewport = NodeViewport(privateCopy, targetWindowClip)
            if (viewport.offscreen || viewport.bounds.isEmpty) {
                if (evictOnTransientMiss) refRegistry.remove(ref)
                throw HelperCommandException(
                    ErrorCode.STALE_ELEMENT,
                    "Element '$ref' (${entry.fingerprint.summary}) has no visible on-screen area.",
                )
            }
            val liveBounds = BoundsBox.fromRect(viewport.bounds)
            if (NodeSemanticFingerprint.hasDisjointAnonymousBounds(entry.fingerprint, liveBounds)) {
                refRegistry.remove(ref)
                throw HelperCommandException(
                    ErrorCode.STALE_ELEMENT,
                    "Element '$ref' (${entry.fingerprint.summary}) moved outside its snapshot bounds (was: ${entry.fingerprint.bounds}; now: $liveBounds).",
                )
            }
            val selected = SelectedElement(
                match = ElementMatch(
                    node = privateCopy,
                    viewport = viewport,
                    windowId = targetWindowId,
                    windowLayer = targetWindowLayer,
                    windowIsInputMethod = targetWindowIsIme,
                ),
                windowSnapshots = snapshots,
                screenWidth = size.x,
                screenHeight = size.y,
            )
            transferred = true
            return selected to "$ref ${currentFp.summary}"
        } finally {
            if (!transferred) {
                privateCopy.recycleCompat()
            }
        }
    }

    suspend fun click(
        service: AccessibilityService,
        selected: SelectedElement,
        durationMs: Long? = null,
        offsetX: Float = 0f,
        offsetY: Float = 0f,
        onBeforeDispatch: () -> Unit = {},
    ): Pair<Float, Float> {
        val resolvedDurationMs = validateClickDurationMs(durationMs)
        val match = selected.match
        val bounds = match.bounds
        if (bounds.isEmpty) {
            throw HelperCommandException(
                ErrorCode.ELEMENT_NOT_FOUND,
                "The matched element has no visible area.",
            )
        }
        val (x, y) = resolveSafeTapAndCheckOcclusion(
            service = service,
            match = match,
            snapshots = selected.windowSnapshots,
            screenWidth = selected.screenWidth,
            screenHeight = selected.screenHeight,
            offsetX = offsetX,
            offsetY = offsetY,
        )
        onBeforeDispatch()
        dispatchTapExact(service, x, y, resolvedDurationMs)
        return x to y
    }

    private fun resolveSafeTapAndCheckOcclusion(
        service: AccessibilityService,
        match: ElementMatch,
        snapshots: List<WindowSnapshot>,
        screenWidth: Int,
        screenHeight: Int,
        offsetX: Float = 0f,
        offsetY: Float = 0f,
    ): Pair<Float, Float> {
        val bounds = match.bounds
        val targetBox = BoundsBox(bounds.left, bounds.top, bounds.right, bounds.bottom)
        val resolvedWidth: Int
        val resolvedHeight: Int
        if (screenWidth > 0 && screenHeight > 0) {
            resolvedWidth = screenWidth
            resolvedHeight = screenHeight
        } else {
            val size = runCatching { TreeDumper.physicalDisplaySize(service) }.getOrNull()
            resolvedWidth = size?.x ?: screenWidth
            resolvedHeight = size?.y ?: screenHeight
        }
        return unwrapTapResolution(
            match = match,
            res = ClickOcclusionGuard.resolveTapTarget(
                targetBounds = targetBox,
                targetWindowId = match.windowId,
                targetWindowLayer = match.windowLayer,
                targetIsInputMethod = match.windowIsInputMethod,
                windows = snapshots,
                helperPackage = service.packageName,
                screenWidth = resolvedWidth,
                screenHeight = resolvedHeight,
                offsetX = offsetX,
                offsetY = offsetY,
            ),
        )
    }

    internal fun unwrapTapResolution(
        match: ElementMatch?,
        res: TargetTapResolution,
    ): Pair<Float, Float> = when (res) {
        is TargetTapResolution.TapPoint -> res.x to res.y
        is TargetTapResolution.InvalidPoint -> throw HelperCommandException(ErrorCode.INVALID_ARGUMENT, res.reason)
        is TargetTapResolution.DisplayMetricsUnavailable -> throw HelperCommandException(ErrorCode.DISPLAY_METRICS_UNAVAILABLE, res.reason)
        is TargetTapResolution.Occluded -> {
            val desc = match?.let(::describe) ?: "target"
            throw HelperCommandException(ErrorCode.TARGET_OCCLUDED, formatOccludedDetail(desc, res.finding))
        }
    }

    internal fun formatOccludedDetail(targetDesc: String, finding: OcclusionFinding): String {
        val b = finding.occluderBounds
        return if (finding.isKeyboard) {
            "Target [$targetDesc] is covered by the active soft keyboard ([${b.left},${b.top}][${b.right},${b.bottom}])."
        } else {
            "Target [$targetDesc] is covered by upper window ${finding.occluderLabel} ([${b.left},${b.top}][${b.right},${b.bottom}])."
        }
    }

    suspend fun clickScreen(
        service: AccessibilityService,
        x: Float,
        y: Float,
        unit: String?,
        description: String,
        durationMs: Long? = null,
        expectedWidth: Int? = null,
        expectedHeight: Int? = null,
        onBeforeDispatch: () -> Unit = {},
    ): Pair<Float, Float> {
        val resolvedDurationMs = validateClickDurationMs(durationMs)
        if (description.isBlank()) {
            throw HelperCommandException(ErrorCode.BAD_REQUEST, "Describe what is at the screen point.")
        }
        val dimensions = TreeDumper.physicalDisplaySize(service)
        if (
            expectedWidth != null &&
            expectedHeight != null &&
            (dimensions.x != expectedWidth || dimensions.y != expectedHeight)
        ) {
            throw HelperCommandException(
                ErrorCode.SCREEN_GEOMETRY_CHANGED,
                "Screen dimensions changed from ${expectedWidth}x${expectedHeight} to ${dimensions.x}x${dimensions.y}; re-observe before clicking coordinates.",
            )
        }
        val px: Float
        val py: Float
        when (unit?.trim()?.lowercase() ?: "px") {
            "px" -> {
                px = x
                py = y
            }
            "percent" -> {
                if (x !in 0f..100f || y !in 0f..100f) {
                    throw HelperCommandException(ErrorCode.BAD_REQUEST, "x and y must be in 0..100 with unit=percent.")
                }
                px = (dimensions.x - 1).coerceAtLeast(0) * x / 100f
                py = (dimensions.y - 1).coerceAtLeast(0) * y / 100f
            }
            else -> throw HelperCommandException(
                ErrorCode.BAD_REQUEST,
                "unit must be \"px\" or \"percent\".",
            )
        }
        if (px < 0f || py < 0f || px >= dimensions.x || py >= dimensions.y) {
            throw HelperCommandException(
                ErrorCode.BAD_REQUEST,
                "Screen point (${px.toInt()},${py.toInt()}) is outside ${dimensions.x}x${dimensions.y} pixels.",
            )
        }
        onBeforeDispatch()
        dispatchTapExact(service, px, py, resolvedDurationMs)
        return px to py
    }

    fun describe(match: ElementMatch): String {
        val node = match.node
        val bounds = match.bounds
        val bits = buildList {
            node.className?.toString()?.takeIf(String::isNotBlank)?.let { add("class=$it") }
            node.viewIdResourceName?.takeIf(String::isNotBlank)?.let { add("id=$it") }
            TreeDumper.textValue(node)?.takeIf(String::isNotBlank)?.let { add("text=\"$it\"") }
            node.contentDescription?.toString()?.takeIf(String::isNotBlank)?.let { add("label=\"$it\"") }
            add("bounds=[${bounds.left},${bounds.top}][${bounds.right},${bounds.bottom}]")
        }
        return bits.joinToString(" ")
    }

    private fun windowPackage(window: AccessibilityWindowInfo): String? {
        val root = try {
            window.root
        } catch (_: Throwable) {
            null
        } ?: return null
        return try {
            root.packageName?.toString()
        } finally {
            root.recycleCompat()
        }
    }

    internal suspend fun dispatchGestureAndAwait(
        service: AccessibilityService,
        gesture: GestureDescription,
        durationMs: Long,
        label: String,
    ) {
        val completed = CompletableDeferred<Boolean>()
        val callback = object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) {
                completed.complete(true)
            }

            override fun onCancelled(gestureDescription: GestureDescription?) {
                completed.complete(false)
            }
        }
        val accepted = try {
            service.dispatchGesture(gesture, callback, Handler(Looper.getMainLooper()))
        } catch (t: Throwable) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "Android rejected $label gesture: ${t.message}", t)
        }
        if (!accepted) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "System rejected $label gesture dispatch.")
        }
        val waitBudgetMs = (durationMs.coerceAtLeast(0L) + 1500L).coerceAtLeast(1500L)
        val ok = withTimeoutOrNull(waitBudgetMs) { completed.await() }
        if (ok == null) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "$label gesture did not complete within ${waitBudgetMs}ms.")
        }
        if (!ok) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "$label gesture was cancelled before completion.")
        }
    }

    internal suspend fun dispatchTapExact(service: AccessibilityService, x: Float, y: Float, durationMs: Long) {
        val path = Path().apply { moveTo(x, y) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, durationMs))
            .build()
        dispatchGestureAndAwait(service, gesture, durationMs, "tap")
    }

}

/** Compiled once per transient event wait. */
internal class FieldMatcher(raw: String?, private val mode: MatchMode, private val field: String) {
    private val needle: String? = raw?.takeIf { it.isNotBlank() }?.trim()
    private val lowered: String? = needle?.lowercase()
    private val regex: Regex? = if (needle != null && mode == MatchMode.REGEX) {
        try {
            // Same flags the caller was told to expect: case-insensitive, and `.` crosses
            // line breaks. The pattern itself stays flag-free so it is portable.
            Regex(needle, setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
        } catch (e: PatternSyntaxException) {
            throw HelperCommandException(
                ErrorCode.INVALID_SELECTOR,
                "$field=\"$needle\" is not a valid regular expression: ${e.description}",
            )
        }
    } else {
        null
    }

    fun matches(actual: CharSequence?): Boolean {
        val query = needle ?: return true
        if (actual == null) return false
        val value = actual.toString().trim()
        return when (mode) {
            MatchMode.EXACT -> value.equals(query, ignoreCase = true)
            MatchMode.CONTAINS -> value.lowercase().contains(lowered ?: query)
            MatchMode.REGEX -> regex?.containsMatchIn(value) ?: false
        }
    }
}
