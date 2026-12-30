package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import dev.tea.androidhelper.helper.protocol.AppEntry
import dev.tea.androidhelper.helper.protocol.AppsResponse
import dev.tea.androidhelper.helper.protocol.BoundsDto
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.KeyName
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.ResolveTargetResponse
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Implements every [HelperCommand]. The single `when` in [execute] is the only dispatch
 * point — add a command type and the compiler demands its implementation.
 */
class HelperCommandExecutor(private val service: HelperAccessibilityService) : CommandExecutor {

    override suspend fun execute(command: HelperCommand): CommandResult = when (command) {
        HelperCommand.Landing -> SimpleResponse(detail = service.sessionLanding())
        is HelperCommand.ClickElement -> clickElement(command)
        is HelperCommand.ClickScreen -> clickScreen(command)
        is HelperCommand.ResolveTarget -> resolveTarget(command)
        is HelperCommand.Swipe -> swipe(command)
        is HelperCommand.SetText -> setText(command)
        is HelperCommand.SetClipboard -> setClipboard(command)
        is HelperCommand.KeyPress -> key(command)
        is HelperCommand.DumpTree -> TreeText(
            TreeDumper.dump(
                service,
                includeSystem = command.includeSystem,
                includeInvisible = command.includeInvisible,
                windowFilter = command.windowFilter,
                refRegistry = service.refRegistry,
            ),
        )
        is HelperCommand.Screenshot -> screenshot(command)
        is HelperCommand.ListApps -> listApps()
        is HelperCommand.PollState -> service.pollState()
        is HelperCommand.WaitTransient -> waitTransient(command)
        HelperCommand.MarkActionBoundary -> {
            service.markActionBoundary()
            SimpleResponse(detail = "action boundary marked")
        }
    }

    private suspend fun waitTransient(command: HelperCommand.WaitTransient): CommandResult =
        executeWaitTransient(
            command = command,
            awaitEvent = { timeoutMs, predicate -> service.awaitTransient(timeoutMs, predicate) },
            nowMs = SystemClock::uptimeMillis,
        )

    private suspend fun resolveActionTarget(
        ref: String,
        timeoutMs: Long?,
    ): Pair<SelectedElement, String> {
        if (ref.isBlank()) {
            throw HelperCommandException(ErrorCode.INVALID_ARGUMENT, "ref must be a non-empty string.")
        }
        return AccessibilityActions.resolveRefForActionWithTimeout(
            service = service,
            refRegistry = service.refRegistry,
            ref = ref,
            timeoutMs = resolveClickTimeoutMs(timeoutMs),
        )
    }

    private suspend fun clickElement(command: HelperCommand.ClickElement): CommandResult =
        executeClickElement(
            command = command,
            resolveTarget = ::resolveActionTarget,
            performClick = { selected, durationMs, offsetX, offsetY ->
                AccessibilityActions.click(
                    service = service,
                    selected = selected,
                    durationMs = durationMs,
                    offsetX = offsetX,
                    offsetY = offsetY,
                    onBeforeDispatch = { service.markActionBoundary() },
                )
            },
            dispose = SelectedElement::dispose,
        )

    private suspend fun clickScreen(command: HelperCommand.ClickScreen): CommandResult {
        val (x, y) = AccessibilityActions.clickScreen(
            service,
            command.x,
            command.y,
            command.unit,
            command.description,
            command.durationMs,
            command.expectedWidth,
            command.expectedHeight,
            onBeforeDispatch = { service.markActionBoundary() },
        )
        return SimpleResponse(detail = "clicked ${command.description} at ${x.toInt()},${y.toInt()}")
    }

    private suspend fun resolveTarget(command: HelperCommand.ResolveTarget): CommandResult {
        val (selected, targetDesc) = resolveActionTarget(
            ref = command.ref,
            timeoutMs = 0L,
        )
        return try {
            val b = selected.match.bounds
            ResolveTargetResponse(
                ok = true,
                bounds = BoundsDto(left = b.left, top = b.top, right = b.right, bottom = b.bottom),
                detail = "resolved $targetDesc",
            )
        } finally {
            selected.dispose()
        }
    }

    private suspend fun swipe(command: HelperCommand.Swipe): CommandResult {
        validateSwipeCoordinates(command.x1, command.y1, command.x2, command.y2)
        val holdStartMs = validateOptionalHoldMs(command.holdStartMs, MAX_HOLD_START_MS, "hold_start_ms")
        val explicitHoldEndMs = command.holdEndMs?.let { validateOptionalHoldMs(it, MAX_HOLD_END_MS, "hold_end_ms") }
        val effectiveHoldEndMs = explicitHoldEndMs ?: if (command.holdEnd) SCROLL_END_HOLD_MS else 0L
        val isDrag = holdStartMs > 0L || explicitHoldEndMs != null
        val duration = resolveDragDurationMs(command.duration, holdEnd = command.holdEnd || effectiveHoldEndMs > 0L, isDrag = isDrag)
        val verb = when {
            holdStartMs > 0L -> "drag"
            effectiveHoldEndMs > 0L -> "scroll"
            else -> "swipe"
        }
        val label = "$verb ${command.x1.toInt()},${command.y1.toInt()} -> ${command.x2.toInt()},${command.y2.toInt()}"
        service.markActionBoundary()
        val segmentHoldEnd = computeScrollHoldEndPoint(command.x1, command.y1, command.x2, command.y2)
        val movePath = Path().apply {
            moveTo(command.x1, command.y1)
            if (segmentHoldEnd != null) {
                lineTo(command.x2, command.y2)
            }
        }
        val holdEndPt = if (effectiveHoldEndMs > 0L) segmentHoldEnd else null

        var activeStroke: GestureDescription.StrokeDescription? = null
        if (holdStartMs > 0L) {
            val startHoldPath = Path().apply { moveTo(command.x1, command.y1) }
            val startStroke = GestureDescription.StrokeDescription(startHoldPath, 0L, holdStartMs, true)
            AccessibilityActions.dispatchGestureAndAwait(
                service,
                GestureDescription.Builder().addStroke(startStroke).build(),
                holdStartMs,
                "$label (hold-start)",
            )
            activeStroke = startStroke
        }

        val moveWillContinue = holdEndPt != null
        val moveStroke = if (activeStroke != null) {
            activeStroke.continueStroke(movePath, 0L, duration, moveWillContinue)
        } else {
            GestureDescription.StrokeDescription(movePath, 0L, duration, moveWillContinue)
        }
        AccessibilityActions.dispatchGestureAndAwait(
            service,
            GestureDescription.Builder().addStroke(moveStroke).build(),
            duration,
            label,
        )

        if (holdEndPt != null) {
            val (holdX, holdY) = holdEndPt
            val holdPath = Path().apply {
                moveTo(command.x2, command.y2)
                lineTo(holdX, holdY)
            }
            val holdStroke = moveStroke.continueStroke(holdPath, 0L, effectiveHoldEndMs, false)
            AccessibilityActions.dispatchGestureAndAwait(
                service,
                GestureDescription.Builder().addStroke(holdStroke).build(),
                effectiveHoldEndMs,
                "$label (hold-end)",
            )
        }
        return SimpleResponse(
            detail = label,
            warning = if (segmentHoldEnd == null) "Gesture has no movement and may trigger a click." else null,
        )
    }

    private suspend fun setText(command: HelperCommand.SetText): CommandResult =
        executeSetText(
            command = command,
            resolveTarget = { ref -> resolveActionTarget(ref, timeoutMs = 0L).first },
            onBeforeDispatch = { service.markActionBoundary() },
            wrap = { wrapSetTextTarget(it) },
            dispose = SelectedElement::dispose,
        )

    private suspend fun setClipboard(command: HelperCommand.SetClipboard): CommandResult {
        service.markActionBoundary()
        if (!service.stageClipboard(command.text)) {
            throw HelperCommandException(
                ErrorCode.CLIPBOARD_FAILED,
                "Could not write text to the device clipboard.",
            )
        }
        return SimpleResponse(detail = "clipboard staged (${command.text.length} chars)")
    }

    private fun key(command: HelperCommand.KeyPress): CommandResult {
        val (action, name) = when (command.key) {
            KeyName.BACK -> AccessibilityService.GLOBAL_ACTION_BACK to "back"
            KeyName.HOME -> AccessibilityService.GLOBAL_ACTION_HOME to "home"
            KeyName.RECENTS -> AccessibilityService.GLOBAL_ACTION_RECENTS to "recents"
            KeyName.NOTIFICATIONS -> AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS to "notifications"
        }
        val count = command.count.coerceIn(1, 200)
        service.markActionBoundary()
        repeat(count) {
            if (!service.performGlobalAction(action)) {
                throw HelperCommandException(ErrorCode.KEY_FAILED, "performGlobalAction($name) returned false.")
            }
        }
        return SimpleResponse(detail = if (count > 1) "key $name x$count" else "key $name")
    }

    private suspend fun screenshot(command: HelperCommand.Screenshot): CommandResult =
        withContext(Dispatchers.IO) {
            TreeDumper.screenshotImage(service, command.quality)
        } ?: throw HelperCommandException(ErrorCode.SCREENSHOT_FAILED)

    private fun wrapSetTextTarget(selected: SelectedElement): SetTextTarget {
        val node = selected.match.node
        val windowFocused = isTargetWindowFocused(selected.match.windowId, selected.windowSnapshots)
        return object : SetTextTarget {
            override val isEditable: Boolean get() = node.isEditable
            override val isFocused: Boolean get() = node.isFocused && windowFocused
            override val text: String
                get() = if (node.isShowingHintText) "" else node.text?.toString() ?: ""

            override fun setText(next: String): Boolean {
                val args = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
                }
                return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            }
        }
    }

    private suspend fun listApps(): CommandResult =
        withContext(Dispatchers.IO) {
            val pm = service.packageManager
            val launcherIntent = Intent(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_LAUNCHER)
            }
            val launcherLabels = pm.queryIntentActivities(launcherIntent, 0)
                .asSequence()
                .sortedBy { it.activityInfo?.name.orEmpty() }
                .mapNotNull { resolved ->
                    val packageName = resolved.activityInfo?.packageName ?: return@mapNotNull null
                    val label = runCatching { resolved.loadLabel(pm).toString() }
                        .getOrNull()
                        ?.takeIf { it.isNotBlank() }
                        ?: return@mapNotNull null
                    packageName to label
                }
                .distinctBy { it.first }
                .toMap()
            val apps = pm.getInstalledApplications(0)
                .asSequence()
                .map { info ->
                    val label = launcherLabels[info.packageName]
                        ?: runCatching { pm.getApplicationLabel(info).toString() }.getOrDefault("")
                    AppEntry(packageName = info.packageName, label = label)
                }
                .distinctBy { it.packageName }
                .sortedBy { it.packageName }
                .toList()
            AppsResponse(apps = apps)
        }

    internal interface SetTextTarget {
        val isEditable: Boolean
        val isFocused: Boolean
        val text: String
        fun setText(next: String): Boolean
    }

    companion object {
        internal const val MIN_DRAG_DURATION_MS = 50L
        internal const val MAX_SWIPE_DURATION_MS = 1_000L
        internal const val DEFAULT_SWIPE_DURATION_MS = 250L
        internal const val MAX_SCROLL_DURATION_MS = 2_000L
        internal const val MAX_DRAG_DURATION_MS = 3_000L
        internal const val DEFAULT_SCROLL_DURATION_MS = 400L
        internal const val SCROLL_END_HOLD_MS = 250L
        internal const val MAX_HOLD_START_MS = 5_000L
        internal const val MAX_HOLD_END_MS = 2_000L
        internal const val SCROLL_END_HOLD_EPSILON_PX = 1f
        internal const val DEFAULT_WAIT_TRANSIENT_TIMEOUT_MS = 3_000L
        internal const val MIN_WAIT_TRANSIENT_TIMEOUT_MS = 100L
        internal const val MAX_WAIT_TRANSIENT_TIMEOUT_MS = 5_000L

        internal fun validateOptionalHoldMs(raw: Long?, maxMs: Long, fieldName: String): Long {
            val value = raw ?: return 0L
            if (value < 0L || value > maxMs) {
                throw HelperCommandException(ErrorCode.BAD_REQUEST, "$fieldName must be between 0 and $maxMs.")
            }
            return value
        }

        internal fun validateSwipeCoordinates(x1: Float, y1: Float, x2: Float, y2: Float) {
            if (!x1.isFinite() || !y1.isFinite() || !x2.isFinite() || !y2.isFinite()) {
                throw HelperCommandException(
                    ErrorCode.BAD_REQUEST,
                    "Swipe coordinates must be finite numbers.",
                )
            }
            if (x1 < 0f || y1 < 0f || x2 < 0f || y2 < 0f) {
                throw HelperCommandException(
                    ErrorCode.BAD_REQUEST,
                    "Swipe coordinates must be non-negative pixels (got ($x1,$y1) -> ($x2,$y2)).",
                )
            }
        }

        internal fun resolveDragDurationMs(
            rawDuration: Long?,
            holdEnd: Boolean,
            isDrag: Boolean = false,
        ): Long {
            val defaultMs = if (holdEnd || isDrag) DEFAULT_SCROLL_DURATION_MS else DEFAULT_SWIPE_DURATION_MS
            val maxMs = when {
                isDrag -> MAX_DRAG_DURATION_MS
                holdEnd -> MAX_SCROLL_DURATION_MS
                else -> MAX_SWIPE_DURATION_MS
            }
            return (rawDuration ?: defaultMs).coerceIn(MIN_DRAG_DURATION_MS, maxMs)
        }

        /**
         * Returns the endpoint for the post-scroll anti-fling hold stroke, nudged by at most 1px
         * back along the drag segment so [GestureDescription] emits real `ACTION_MOVE` samples
         * across the 250ms hold (flushing `VelocityTracker`'s 100ms horizon even on `ScrollView` /
         * `NestedScrollView`, which compute fling velocity before adding `ACTION_UP`), while
         * staying strictly within the original segment bounds. Returns `null` for zero-length drags.
         */
        internal fun computeScrollHoldEndPoint(
            x1: Float,
            y1: Float,
            x2: Float,
            y2: Float,
        ): Pair<Float, Float>? {
            val dx = (x2 - x1).toDouble()
            val dy = (y2 - y1).toDouble()
            val dist = kotlin.math.hypot(dx, dy)
            if (dist <= 0.0 || !dist.isFinite()) return null
            val step = minOf(SCROLL_END_HOLD_EPSILON_PX.toDouble(), dist)
            val ux = dx / dist
            val uy = dy / dist
            return (x2 - (ux * step).toFloat()) to (y2 - (uy * step).toFloat())
        }

        internal fun resolveClickTimeoutMs(timeoutMs: Long?): Long =
            (timeoutMs ?: AccessibilityActions.DEFAULT_CLICK_TIMEOUT_MS)
                .coerceIn(0L, AccessibilityActions.MAX_CLICK_TIMEOUT_MS)

        internal suspend fun <T> executeClickElement(
            command: HelperCommand.ClickElement,
            resolveTarget: suspend (ref: String, timeoutMs: Long?) -> Pair<T, String>,
            performClick: suspend (selected: T, durationMs: Long?, offsetX: Float, offsetY: Float) -> Pair<Float, Float>,
            dispose: (T) -> Unit,
        ): CommandResult {
            val requestedDuration = command.durationMs
            if (requestedDuration != null) {
                AccessibilityActions.validateClickDurationMs(requestedDuration)
            }
            val (selected, targetDesc) = resolveTarget(command.ref, command.timeoutMs)
            return try {
                val (x, y) = performClick(
                    selected,
                    requestedDuration,
                    command.offsetX ?: 0f,
                    command.offsetY ?: 0f,
                )
                val detail = if (requestedDuration != null) {
                    "pressed $targetDesc at ${x.toInt()},${y.toInt()} for ${requestedDuration}ms"
                } else {
                    "clicked $targetDesc at ${x.toInt()},${y.toInt()}"
                }
                SimpleResponse(detail = detail)
            } finally {
                dispose(selected)
            }
        }

        internal suspend fun executeWaitTransient(
            command: HelperCommand.WaitTransient,
            awaitEvent: suspend (Long, (HelperEventDto) -> Boolean) -> HelperEventDto?,
            nowMs: () -> Long,
        ): TransientWaitResponse {
            if (command.text.isBlank()) {
                throw HelperCommandException(
                    ErrorCode.INVALID_SELECTOR,
                    "text must be a non-empty string.",
                )
            }
            val timeoutMs = command.timeoutMs ?: DEFAULT_WAIT_TRANSIENT_TIMEOUT_MS
            if (timeoutMs < MIN_WAIT_TRANSIENT_TIMEOUT_MS || timeoutMs > MAX_WAIT_TRANSIENT_TIMEOUT_MS) {
                throw HelperCommandException(
                    ErrorCode.BAD_REQUEST,
                    "timeout_ms must be between $MIN_WAIT_TRANSIENT_TIMEOUT_MS and $MAX_WAIT_TRANSIENT_TIMEOUT_MS.",
                )
            }
            val matcher = FieldMatcher(
                raw = command.text,
                mode = command.matchMode ?: MatchMode.CONTAINS,
                field = "text",
            )
            val startedAt = nowMs()
            val hit = awaitEvent(timeoutMs) { event -> matcher.matches(event.text) }
            val elapsedMs = (nowMs() - startedAt).coerceAtLeast(0L)
            return if (hit != null) {
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = hit.kind,
                    text = hit.text,
                    elapsedMs = elapsedMs,
                )
            } else {
                TransientWaitResponse(
                    matched = false,
                    timedOut = true,
                    elapsedMs = elapsedMs,
                )
            }
        }

        internal fun isTargetWindowFocused(
            targetWindowId: Int?,
            windowSnapshots: List<WindowSnapshot>,
        ): Boolean {
            if (targetWindowId == null || windowSnapshots.isEmpty()) return true
            val matched = windowSnapshots.firstOrNull { it.id == targetWindowId } ?: return true
            return matched.isFocusedOrActive
        }

        internal suspend fun <T> executeSetText(
            command: HelperCommand.SetText,
            resolveTarget: suspend (ref: String) -> T,
            onBeforeDispatch: () -> Unit = {},
            wrap: (T) -> SetTextTarget,
            dispose: (T) -> Unit = {},
        ): CommandResult {
            if (command.ref.isBlank()) {
                throw HelperCommandException(
                    ErrorCode.INVALID_ARGUMENT,
                    "ref must be a non-empty string.",
                )
            }
            val selected = resolveTarget(command.ref)
            return try {
                applySetText(
                    target = wrap(selected),
                    targetRef = command.ref,
                    text = command.text,
                    append = command.append,
                    onBeforeDispatch = onBeforeDispatch,
                )
            } finally {
                dispose(selected)
            }
        }

        internal fun applySetText(
            target: SetTextTarget,
            targetRef: String,
            text: String,
            append: Boolean,
            onBeforeDispatch: () -> Unit = {},
        ): CommandResult {
            if (!target.isEditable) {
                throw HelperCommandException(
                    ErrorCode.NOT_EDITABLE,
                    "Target element $targetRef is not editable.",
                )
            }
            if (!target.isFocused) {
                throw HelperCommandException(
                    ErrorCode.NO_FOCUS,
                    "Target element $targetRef does not have input focus.",
                )
            }
            val next = if (append) target.text + text else text
            onBeforeDispatch()
            if (!target.setText(next)) {
                throw HelperCommandException(
                    ErrorCode.SET_TEXT_REJECTED,
                    "Target element $targetRef rejected ACTION_SET_TEXT.",
                )
            }
            return SimpleResponse(detail = "${if (append) "appended" else "set"} $targetRef (${text.length} chars)")
        }
    }
}
