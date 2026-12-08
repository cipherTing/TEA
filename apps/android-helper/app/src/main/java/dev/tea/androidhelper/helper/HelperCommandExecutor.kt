package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.AppEntry
import dev.tea.androidhelper.helper.protocol.AppsResponse
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ElementSelector
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.KeyName
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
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
        is HelperCommand.LongPressElement -> longPressElement(command)
        is HelperCommand.FindElements -> findElements(command)
        is HelperCommand.Swipe -> swipe(command)
        is HelperCommand.SetText -> setText(command)
        is HelperCommand.SetClipboard -> setClipboard(command)
        is HelperCommand.KeyPress -> key(command.key)
        is HelperCommand.DoubleTap -> doubleTap(command)
        is HelperCommand.Drag -> drag(command)
        is HelperCommand.Pinch -> pinch(command)
        is HelperCommand.DumpTree -> TreeText(TreeDumper.dump(service, includeSystem = command.includeSystem))
        is HelperCommand.Screenshot -> screenshot(command)
        is HelperCommand.ListApps -> listApps()
        is HelperCommand.PollState -> service.pollState()
        is HelperCommand.WaitTransient -> waitTransient(command)
    }

    // ----- commands -----

    private suspend fun waitTransient(command: HelperCommand.WaitTransient): CommandResult =
        executeWaitTransient(
            command = command,
            awaitEvent = { timeoutMs, predicate -> service.awaitTransient(timeoutMs, predicate) },
            nowMs = SystemClock::uptimeMillis,
        )

    private suspend fun clickElement(command: HelperCommand.ClickElement): CommandResult {
        val match = AccessibilityActions.awaitOne(
            service,
            command.selector,
            command.timeoutMs ?: 3000L,
        )
        return try {
            service.markActionBoundary()
            val (x, y) = AccessibilityActions.click(service, match)
            SimpleResponse(detail = "clicked ${AccessibilityActions.describe(match)} at ${x.toInt()},${y.toInt()}")
        } finally {
            match.dispose()
        }
    }

    private suspend fun clickScreen(command: HelperCommand.ClickScreen): CommandResult {
        service.markActionBoundary()
        val (x, y) = AccessibilityActions.clickScreen(
            service,
            command.x,
            command.y,
            command.unit,
            command.description,
            command.durationMs,
            command.expectedWidth,
            command.expectedHeight,
        )
        return SimpleResponse(detail = "clicked ${command.description} at ${x.toInt()},${y.toInt()}")
    }

    private suspend fun longPressElement(command: HelperCommand.LongPressElement): CommandResult {
        val match = AccessibilityActions.awaitOne(
            service,
            command.selector,
            command.timeoutMs ?: 3000L,
        )
        val duration = (command.durationMs ?: 700L).coerceIn(200L, 10_000L)
        return try {
            service.markActionBoundary()
            val (x, y) = AccessibilityActions.click(service, match, duration)
            SimpleResponse(detail = "long-pressed ${AccessibilityActions.describe(match)} at ${x.toInt()},${y.toInt()} for ${duration}ms")
        } finally {
            match.dispose()
        }
    }

    private fun findElements(command: HelperCommand.FindElements): CommandResult {
        val selector = resolveFindSelector(command)
        val outcome = AccessibilityActions.findOutcome(service, selector)
        val matches = outcome.matches
        val limit = (command.limit ?: 20).coerceIn(1, 100)
        return try {
            val selected = selectFindMatches(matches, selector, limit) {
                AccessibilityActions.candidateSuffix(service, selector)
            }
            if (selected.isEmpty()) {
                TreeText("")
            } else {
                TreeText(TreeDumper.dumpMatches(service, selected))
            }
        } finally {
            matches.forEach { it.dispose() }
        }
    }

    private suspend fun swipe(command: HelperCommand.Swipe): CommandResult {
        val duration = (command.duration ?: 400L).coerceIn(50L, 5000L)
        val label = "swipe ${command.x1.toInt()},${command.y1.toInt()} -> ${command.x2.toInt()},${command.y2.toInt()}"
        val path = Path().apply {
            moveTo(command.x1, command.y1)
            lineTo(command.x2, command.y2)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
            .build()
        service.markActionBoundary()
        AccessibilityActions.dispatchGestureAndAwait(service, gesture, duration, label)
        return SimpleResponse(detail = label)
    }

    private suspend fun doubleTap(command: HelperCommand.DoubleTap): CommandResult {
        service.markActionBoundary()
        AccessibilityActions.dispatchTap(service, command.x, command.y, 60L)
        delay(60L)
        AccessibilityActions.dispatchTap(service, command.x, command.y, 60L)
        return SimpleResponse(detail = "double_tap ${command.x.toInt()},${command.y.toInt()}")
    }

    private suspend fun drag(command: HelperCommand.Drag): CommandResult {
        val duration = (command.duration ?: 1200L).coerceIn(200L, 5000L)
        val path = Path().apply {
            moveTo(command.x1, command.y1)
            lineTo(command.x2, command.y2)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
            .build()
        service.markActionBoundary()
        AccessibilityActions.dispatchGestureAndAwait(service, gesture, duration, "drag")
        return SimpleResponse(
            detail = "drag ${command.x1.toInt()},${command.y1.toInt()} -> " +
                "${command.x2.toInt()},${command.y2.toInt()} ${duration}ms",
        )
    }

    private suspend fun pinch(command: HelperCommand.Pinch): CommandResult {
        val scale = command.scale
        if (scale <= 0f || scale > 8f) {
            throw HelperCommandException(ErrorCode.BAD_REQUEST, "scale must be in (0, 8].")
        }
        val size = TreeDumper.physicalDisplaySize(service)
        val geom = pinchCoords(
            width = size.x.toFloat(),
            height = size.y.toFloat(),
            scale = scale,
            x = command.x,
            y = command.y,
        )
        val duration = (command.duration ?: 300L).coerceIn(100L, 1500L)
        val p1 = Path().apply {
            moveTo(geom.cx - geom.r, geom.cy)
            lineTo(geom.cx - geom.rEnd, geom.cy)
        }
        val p2 = Path().apply {
            moveTo(geom.cx + geom.r, geom.cy)
            lineTo(geom.cx + geom.rEnd, geom.cy)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(p1, 0L, duration))
            .addStroke(GestureDescription.StrokeDescription(p2, 0L, duration))
            .build()
        service.markActionBoundary()
        AccessibilityActions.dispatchGestureAndAwait(service, gesture, duration, "pinch")
        return SimpleResponse(detail = "pinch scale=$scale center=${geom.cx.toInt()},${geom.cy.toInt()}")
    }

    private suspend fun setText(command: HelperCommand.SetText): CommandResult {
        service.markActionBoundary()
        var targetBox: BoundsBox? = null
        if (command.target != null) {
            val match = AccessibilityActions.awaitOne(
                service,
                command.target,
                command.timeoutMs ?: 3000L,
            )
            targetBox = BoundsBox(match.bounds.left, match.bounds.top, match.bounds.right, match.bounds.bottom)
            val alreadyFocused = match.node.isFocused && match.node.isEditable
            try {
                if (!alreadyFocused) {
                    AccessibilityActions.click(service, match)
                }
            } finally {
                match.dispose()
            }
            if (!alreadyFocused) {
                delay(80L)
                val waitStart = SystemClock.uptimeMillis()
                val focusCapMs = (command.timeoutMs ?: 3000L).coerceIn(300L, 2500L)
                while (true) {
                    val focusedBox = readFocusedBounds()
                    val waitState = FocusTargetMatcher.evaluateFocusWait(
                        focusedBox = focusedBox,
                        targetBox = targetBox,
                    )
                    if (waitState != FocusWaitState.WAITING) break
                    if (SystemClock.uptimeMillis() - waitStart >= focusCapMs) break
                    delay(50L)
                }
            }
        }
        val focused = if (command.target == null) {
            awaitEditableFocus(
                timeoutMs = command.timeoutMs ?: 1500L,
                probe = { findFocusedInput() },
                isEditable = { it.isEditable },
                dispose = { it.recycleCompat() },
            )
        } else {
            findFocusedInput()
        }
        if (command.target != null) {
            return completeTargetedSetText(
                focused = focused,
                focusedBox = focused?.let(::nodeBoundsBox),
                targetBox = targetBox,
                text = command.text,
                append = command.append,
                tryDirectRecovery = { tryDirectRecoverySetText(command) },
                applyOnFocused = { applySetText(wrapSetTextTarget(it), command.text, command.append) },
                dispose = { it.recycleCompat() },
            )
        }
        return try {
            applySetText(focused?.let(::wrapSetTextTarget), command.text, command.append)
        } finally {
            focused?.recycleCompat()
        }
    }

    private suspend fun setClipboard(command: HelperCommand.SetClipboard): CommandResult {
        service.markActionBoundary()
        val staged = withContext(Dispatchers.IO) {
            service.stageClipboard(command.text)
        }
        if (!staged) {
            throw HelperCommandException(
                ErrorCode.CLIPBOARD_FAILED,
                "Could not write text to the device clipboard.",
            )
        }
        return SimpleResponse(detail = "clipboard staged (${command.text.length} chars)")
    }

    private fun trySetTextOnNode(node: AccessibilityNodeInfo, text: String, append: Boolean): Boolean {
        if (!node.isEditable) return false
        val current = if (node.isShowingHintText) "" else (node.text?.toString() ?: "")
        val next = if (append) current + text else text
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
        }
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun tryDirectRecoverySetText(command: HelperCommand.SetText): Boolean {
        val selector = command.target ?: return false
        val matches = AccessibilityActions.find(service, selector)
        return try {
            val picked = when (val idx = selector.index) {
                null -> if (matches.size == 1) matches[0] else null
                else -> matches.getOrNull(idx)
            } ?: return false
            if (!picked.node.isEditable) return false
            picked.node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            trySetTextOnNode(picked.node, command.text, command.append)
        } finally {
            matches.forEach(ElementMatch::dispose)
        }
    }

    private fun nodeBoundsBox(node: AccessibilityNodeInfo): BoundsBox {
        val rect = Rect()
        node.getBoundsInScreen(rect)
        return BoundsBox(rect.left, rect.top, rect.right, rect.bottom)
    }

    private fun readFocusedBounds(): BoundsBox? {
        val editable = findFocusedInput() ?: return null
        return try {
            nodeBoundsBox(editable)
        } finally {
            editable.recycleCompat()
        }
    }

    private fun findFocusedInput(): AccessibilityNodeInfo? {
        val root = service.rootInActiveWindow ?: return null
        return try {
            root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        } finally {
            root.recycleCompat()
        }
    }

    private fun key(key: KeyName): CommandResult = when (key) {
        KeyName.BACK -> globalKey(AccessibilityService.GLOBAL_ACTION_BACK, "back")
        KeyName.HOME -> globalKey(AccessibilityService.GLOBAL_ACTION_HOME, "home")
        KeyName.RECENTS -> globalKey(AccessibilityService.GLOBAL_ACTION_RECENTS, "recents")
        KeyName.NOTIFICATIONS -> globalKey(AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS, "notifications")
    }

    private suspend fun screenshot(command: HelperCommand.Screenshot): CommandResult {
        val image = withContext(Dispatchers.IO) {
            captureScreenshot(command.windowOnly, command.quality)
        } ?: throw HelperCommandException(ErrorCode.SCREENSHOT_FAILED)
        return ImageBytes(
            bytes = image.bytes,
            width = image.width,
            height = image.height,
            format = image.format,
        )
    }

    // ----- internals -----

    private fun globalKey(action: Int, name: String): CommandResult {
        service.markActionBoundary()
        val ok = service.performGlobalAction(action)
        if (!ok) {
            throw HelperCommandException(ErrorCode.KEY_FAILED, "performGlobalAction($name) returned false.")
        }
        return SimpleResponse(detail = "key $name")
    }

    private fun wrapSetTextTarget(node: AccessibilityNodeInfo): SetTextTarget = object : SetTextTarget {
        override val isEditable: Boolean get() = node.isEditable
        override val text: String
            get() = if (node.isShowingHintText) "" else node.text?.toString() ?: ""

        override fun setText(next: String): Boolean {
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
            }
            return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        }
    }

    private fun captureScreenshot(
        windowOnly: Boolean,
        quality: Int,
    ): CapturedImage? {
        if (windowOnly && Build.VERSION.SDK_INT >= 34) {
            val allWindows = try {
                service.windows
            } catch (_: Throwable) {
                emptyList()
            }
            try {
                val win = allWindows.firstOrNull {
                    it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.isActive
                } ?: allWindows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
                if (win != null) {
                    TreeDumper.screenshotWindowImage(service, win.id, quality)?.let { return it }
                }
            } catch (_: Throwable) {
            } finally {
                allWindows.forEach(AccessibilityWindowInfo::recycleCompat)
            }
        }
        return TreeDumper.screenshotImage(service, quality)
    }

    /**
     * Display labels for all installed applications visible to this helper. Launcher labels
     * take precedence so names match the icons users see. There is no query or size limit.
     */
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

    internal data class PinchCoords(val cx: Float, val cy: Float, val r: Float, val rEnd: Float)

    internal interface SetTextTarget {
        val isEditable: Boolean
        val text: String
        fun setText(next: String): Boolean
    }

    companion object {
        internal const val DEFAULT_WAIT_TRANSIENT_TIMEOUT_MS = 3_000L
        internal const val MIN_WAIT_TRANSIENT_TIMEOUT_MS = 100L
        internal const val MAX_WAIT_TRANSIENT_TIMEOUT_MS = 5_000L

        internal fun resolveFindSelector(command: HelperCommand.FindElements): ElementSelector =
            command.selector.copy(includeSystemUi = command.includeSystemUi || command.selector.includeSystemUi)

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

        internal suspend fun <T> awaitEditableFocus(
            timeoutMs: Long,
            pollIntervalMs: Long = 50L,
            nowMs: () -> Long = { SystemClock.uptimeMillis() },
            sleepMs: suspend (Long) -> Unit = { delay(it) },
            probe: () -> T?,
            isEditable: (T) -> Boolean,
            dispose: (T) -> Unit = {},
        ): T? {
            val budgetMs = timeoutMs.coerceIn(0L, 2_500L)
            val deadline = nowMs() + budgetMs
            var latest = probe()
            while ((latest == null || !isEditable(latest)) && nowMs() < deadline) {
                val remaining = deadline - nowMs()
                if (remaining <= 0L) break
                latest?.let(dispose)
                latest = null
                sleepMs(minOf(pollIntervalMs, remaining))
                latest = probe()
            }
            return latest
        }

        internal fun <T> completeTargetedSetText(
            focused: T?,
            focusedBox: BoundsBox?,
            targetBox: BoundsBox?,
            text: String,
            append: Boolean,
            tryDirectRecovery: () -> Boolean,
            applyOnFocused: (T) -> CommandResult,
            dispose: (T) -> Unit = {},
        ): CommandResult {
            if (focused == null) {
                if (tryDirectRecovery()) {
                    return SimpleResponse(detail = "${if (append) "appended" else "set"} (${text.length} chars)")
                }
                throw HelperCommandException(
                    ErrorCode.NO_FOCUS,
                    "Tapped target did not acquire input focus.",
                )
            }
            if (targetBox != null && FocusTargetMatcher.isWrongFieldFocused(focusedBox, targetBox)) {
                dispose(focused)
                if (tryDirectRecovery()) {
                    return SimpleResponse(detail = "${if (append) "appended" else "set"} (${text.length} chars)")
                }
                throw HelperCommandException(
                    ErrorCode.NO_FOCUS,
                    "Tapped target did not acquire input focus; focus remains on a different field.",
                )
            }
            return try {
                applyOnFocused(focused)
            } finally {
                dispose(focused)
            }
        }

        internal fun applySetText(
            focused: SetTextTarget?,
            text: String,
            append: Boolean,
        ): CommandResult {
            if (focused == null) {
                throw HelperCommandException(
                    ErrorCode.NO_FOCUS,
                    "No focused text field. Tap the field first or pass a selector.",
                )
            }
            if (!focused.isEditable) {
                throw HelperCommandException(
                    ErrorCode.NOT_EDITABLE,
                    "The focused node is not editable via accessibility; use paste instead.",
                )
            }
            val next = if (append) focused.text + text else text
            if (!focused.setText(next)) {
                throw HelperCommandException(
                    ErrorCode.SET_TEXT_REJECTED,
                    "The focused field rejected ACTION_SET_TEXT; use paste instead.",
                )
            }
            return SimpleResponse(detail = "${if (append) "appended" else "set"} (${text.length} chars)")
        }

        internal fun <T> selectFindMatches(
            matches: List<T>,
            selector: ElementSelector,
            limit: Int,
            candidateSuffix: () -> String = { "" },
        ): List<T> {
            if (matches.isEmpty()) return emptyList()
            val selected = selector.index?.let { index ->
                if (index >= matches.size) {
                    throw HelperCommandException(
                        ErrorCode.ELEMENT_INDEX_OUT_OF_RANGE,
                        "index $index is out of range: ${matches.size} element(s) match " +
                            "${selector.describe()}${candidateSuffix()}",
                    )
                }
                listOf(matches[index])
            } ?: matches
            return selected.take(limit)
        }

        internal fun pinchCoords(
            width: Float,
            height: Float,
            scale: Float,
            x: Float?,
            y: Float?,
        ): PinchCoords {
            val cx = x ?: (width / 2f)
            val cy = y ?: (height / 2f)
            val r = minOf(width, height) * 0.12f
            val rEnd = (r * scale).coerceAtMost(minOf(width, height) / 2f - 32f)
            return PinchCoords(cx, cy, r, rEnd)
        }
    }
}
