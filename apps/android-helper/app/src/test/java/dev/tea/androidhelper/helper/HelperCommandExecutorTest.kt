package dev.tea.androidhelper.helper

import android.os.Build
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HelperCommandExecutorTest {

    private class FakeSetTextTarget(
        override val isEditable: Boolean,
        override val isFocused: Boolean = true,
        initialText: String,
        private val setTextResult: Boolean = true,
    ) : HelperCommandExecutor.SetTextTarget {
        var currentText: String = initialText
        var setTextCalls = mutableListOf<String>()

        override val text: String get() = currentText

        override fun setText(next: String): Boolean {
            setTextCalls += next
            if (setTextResult) currentText = next
            return setTextResult
        }
    }

    private fun expectError(expected: ErrorCode, block: () -> Unit): HelperCommandException {
        try {
            block()
            fail("Expected HelperCommandException($expected)")
        } catch (ex: HelperCommandException) {
            assertEquals(expected, ex.code)
            return ex
        }
        throw AssertionError("unreachable")
    }

    // ----- single-route target-bound applySetText, executeSetText & window focus -----

    @Test
    fun `isTargetWindowFocused rejects unfocused background windows while allowing active and IME-accompanied windows`() {
        val focusedApp = WindowSnapshot(
            id = 10,
            layer = 1,
            bounds = BoundsBox(0, 0, 1080, 2400),
            isInputMethod = false,
            isSystemWindow = false,
            isAccessibilityOverlay = false,
            isFocusedOrActive = true,
            title = "App",
            packageName = "com.example.app",
        )
        val imeWindow = WindowSnapshot(
            id = 11,
            layer = 2,
            bounds = BoundsBox(0, 1500, 1080, 2400),
            isInputMethod = true,
            isSystemWindow = false,
            isAccessibilityOverlay = false,
            isFocusedOrActive = false,
            title = "IME",
            packageName = "com.example.ime",
        )
        val backgroundApp = focusedApp.copy(isFocusedOrActive = false)
        val modalDialog = WindowSnapshot(
            id = 12,
            layer = 3,
            bounds = BoundsBox(100, 800, 980, 1600),
            isInputMethod = false,
            isSystemWindow = false,
            isAccessibilityOverlay = false,
            isFocusedOrActive = true,
            title = "Dialog",
            packageName = "com.example.app",
        )

        // Active app window with soft keyboard up stays focused.
        assertTrue(HelperCommandExecutor.isTargetWindowFocused(10, listOf(focusedApp, imeWindow)))
        // Background app window behind a focused modal dialog loses window focus.
        assertFalse(HelperCommandExecutor.isTargetWindowFocused(10, listOf(backgroundApp, modalDialog)))
        // Missing windowId / empty snapshot list / unmatched windowId fall back conservatively to node.isFocused.
        assertTrue(HelperCommandExecutor.isTargetWindowFocused(null, listOf(backgroundApp, modalDialog)))
        assertTrue(HelperCommandExecutor.isTargetWindowFocused(10, emptyList()))
        assertTrue(HelperCommandExecutor.isTargetWindowFocused(99, listOf(backgroundApp, modalDialog)))
    }

    @Test
    fun `applySetText rejects non-editable, unfocused, and ACTION_SET_TEXT rejection without leaking existing text`() {
        var boundaryCalls = 0

        // Non-editable + unfocused: NOT_EDITABLE wins over NO_FOCUS.
        val nonEditableUnfocused = FakeSetTextTarget(isEditable = false, isFocused = false, initialText = "existing-secret-1")
        val precedenceEx = expectError(ErrorCode.NOT_EDITABLE) {
            HelperCommandExecutor.applySetText(
                target = nonEditableUnfocused,
                targetRef = "@abc123",
                text = "abc",
                append = false,
                onBeforeDispatch = { boundaryCalls += 1 },
            )
        }
        assertEquals("Target element @abc123 is not editable.", precedenceEx.message)
        assertFalse(precedenceEx.message.orEmpty().contains("existing-secret-1"))
        assertTrue(nonEditableUnfocused.setTextCalls.isEmpty())
        assertEquals(0, boundaryCalls)

        val nonEditable = FakeSetTextTarget(isEditable = false, isFocused = true, initialText = "existing-secret-2")
        val notEditable = expectError(ErrorCode.NOT_EDITABLE) {
            HelperCommandExecutor.applySetText(
                target = nonEditable,
                targetRef = "@abc123",
                text = "abc",
                append = false,
                onBeforeDispatch = { boundaryCalls += 1 },
            )
        }
        assertEquals("Target element @abc123 is not editable.", notEditable.message)
        assertFalse(notEditable.message.orEmpty().contains("existing-secret-2"))
        assertTrue(nonEditable.setTextCalls.isEmpty())
        assertEquals(0, boundaryCalls)

        val unfocused = FakeSetTextTarget(isEditable = true, isFocused = false, initialText = "existing-secret-3")
        val noFocus = expectError(ErrorCode.NO_FOCUS) {
            HelperCommandExecutor.applySetText(
                target = unfocused,
                targetRef = "@4kj1bl",
                text = "secret",
                append = false,
                onBeforeDispatch = { boundaryCalls += 1 },
            )
        }
        assertEquals("Target element @4kj1bl does not have input focus.", noFocus.message)
        assertFalse(noFocus.message.orEmpty().contains("existing-secret-3"))
        assertTrue(unfocused.setTextCalls.isEmpty())
        assertEquals(0, boundaryCalls)

        val rejected = FakeSetTextTarget(isEditable = true, isFocused = true, initialText = "existing-secret-4", setTextResult = false)
        val rejectedEx = expectError(ErrorCode.SET_TEXT_REJECTED) {
            HelperCommandExecutor.applySetText(
                target = rejected,
                targetRef = "@4kj1bl",
                text = "abc",
                append = false,
                onBeforeDispatch = { boundaryCalls += 1 },
            )
        }
        assertEquals("Target element @4kj1bl rejected ACTION_SET_TEXT.", rejectedEx.message)
        assertFalse(rejectedEx.message.orEmpty().contains("existing-secret-4"))
        assertEquals(listOf("abc"), rejected.setTextCalls)
        assertEquals(1, boundaryCalls)
    }

    @Test
    fun `applySetText replaces, appends, and clears atomically on the resolved target without echoing pre-existing text`() {
        val node = FakeSetTextTarget(isEditable = true, isFocused = true, initialText = "prior-sensitive-value")
        val replaced = HelperCommandExecutor.applySetText(target = node, targetRef = "@4kj1bl", text = "hello", append = false) as SimpleResponse
        assertEquals(SimpleResponse(detail = "set @4kj1bl (5 chars)"), replaced)
        assertFalse(replaced.detail.contains("prior-sensitive-value"))
        assertEquals("hello", node.currentText)

        assertEquals(
            SimpleResponse(detail = "appended @4kj1bl (6 chars)"),
            HelperCommandExecutor.applySetText(target = node, targetRef = "@4kj1bl", text = " world", append = true),
        )
        assertEquals("hello world", node.currentText)

        assertEquals(
            SimpleResponse(detail = "set @4kj1bl (0 chars)"),
            HelperCommandExecutor.applySetText(target = node, targetRef = "@4kj1bl", text = "", append = false),
        )
        assertEquals("", node.currentText)
    }

    @Test
    fun `executeSetText requires non-blank ref, resolves once with zero polling, gates onBeforeDispatch, and always disposes`(): Unit = runBlocking {
        // 0. Blank ref -> immediate INVALID_ARGUMENT before resolving target or marking action boundary.
        var blankResolves = 0
        var blankBoundary = 0
        expectError(ErrorCode.INVALID_ARGUMENT) {
            runBlocking {
                HelperCommandExecutor.executeSetText<FakeSetTextTarget>(
                    command = HelperCommand.SetText(ref = "   ", text = "hello"),
                    resolveTarget = { _ ->
                        blankResolves += 1
                        FakeSetTextTarget(isEditable = true, isFocused = true, initialText = "")
                    },
                    onBeforeDispatch = { blankBoundary += 1 },
                    wrap = { it },
                )
            }
        }
        assertEquals(0, blankResolves)
        assertEquals(0, blankBoundary)

        // 0b. STALE_ELEMENT from resolveTarget propagates without calling onBeforeDispatch or dispose.
        var staleBoundary = 0
        var staleDisposes = 0
        expectError(ErrorCode.STALE_ELEMENT) {
            runBlocking {
                HelperCommandExecutor.executeSetText<FakeSetTextTarget>(
                    command = HelperCommand.SetText(ref = "@stale0", text = "hello"),
                    resolveTarget = { _ -> throw HelperCommandException(ErrorCode.STALE_ELEMENT, "stale") },
                    onBeforeDispatch = { staleBoundary += 1 },
                    wrap = { it },
                    dispose = { staleDisposes += 1 },
                )
            }
        }
        assertEquals(0, staleBoundary)
        assertEquals(0, staleDisposes)

        // 1. Unfocused target -> immediate NO_FOCUS after 1 resolve, no boundary call, disposed in finally.
        val unfocused = FakeSetTextTarget(isEditable = true, isFocused = false, initialText = "old")
        var unfocusedResolves = 0
        var unfocusedBoundary = 0
        val disposedUnfocused = mutableListOf<FakeSetTextTarget>()
        val noFocus = expectError(ErrorCode.NO_FOCUS) {
            runBlocking {
                HelperCommandExecutor.executeSetText(
                    command = HelperCommand.SetText(ref = "@4kj1bl", text = "hello"),
                    resolveTarget = {
                        unfocusedResolves += 1
                        unfocused
                    },
                    onBeforeDispatch = { unfocusedBoundary += 1 },
                    wrap = { it },
                    dispose = { disposedUnfocused += it },
                )
            }
        }
        assertEquals("Target element @4kj1bl does not have input focus.", noFocus.message)
        assertEquals(1, unfocusedResolves)
        assertEquals(0, unfocusedBoundary)
        assertEquals(listOf(unfocused), disposedUnfocused)
        assertTrue(unfocused.setTextCalls.isEmpty())

        // 2. Non-editable target -> immediate NOT_EDITABLE after 1 resolve, no boundary call, disposed in finally.
        val nonEditable = FakeSetTextTarget(isEditable = false, isFocused = true, initialText = "old")
        var nonEditableResolves = 0
        var nonEditableBoundary = 0
        val disposedNonEditable = mutableListOf<FakeSetTextTarget>()
        val notEditable = expectError(ErrorCode.NOT_EDITABLE) {
            runBlocking {
                HelperCommandExecutor.executeSetText(
                    command = HelperCommand.SetText(ref = "@abc123", text = "hello"),
                    resolveTarget = {
                        nonEditableResolves += 1
                        nonEditable
                    },
                    onBeforeDispatch = { nonEditableBoundary += 1 },
                    wrap = { it },
                    dispose = { disposedNonEditable += it },
                )
            }
        }
        assertEquals("Target element @abc123 is not editable.", notEditable.message)
        assertEquals(1, nonEditableResolves)
        assertEquals(0, nonEditableBoundary)
        assertEquals(listOf(nonEditable), disposedNonEditable)
        assertTrue(nonEditable.setTextCalls.isEmpty())

        // 3. Rejected ACTION_SET_TEXT -> immediate SET_TEXT_REJECTED, boundary called once, disposed in finally.
        val rejected = FakeSetTextTarget(isEditable = true, isFocused = true, initialText = "old", setTextResult = false)
        var rejectedBoundary = 0
        val disposedRejected = mutableListOf<FakeSetTextTarget>()
        expectError(ErrorCode.SET_TEXT_REJECTED) {
            runBlocking {
                HelperCommandExecutor.executeSetText(
                    command = HelperCommand.SetText(ref = "@4kj1bl", text = "hello"),
                    resolveTarget = { rejected },
                    onBeforeDispatch = { rejectedBoundary += 1 },
                    wrap = { it },
                    dispose = { disposedRejected += it },
                )
            }
        }
        assertEquals(1, rejectedBoundary)
        assertEquals(listOf(rejected), disposedRejected)
        assertEquals(listOf("hello"), rejected.setTextCalls)

        // 4. Replace, append, and empty-string clear all succeed on resolved target, fire boundary before setText, and dispose once.
        val editable = FakeSetTextTarget(isEditable = true, isFocused = true, initialText = "stale")
        var editableResolves = 0
        var editableBoundary = 0
        var editableDisposes = 0
        val replaced = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(ref = "@4kj1bl", text = "hello"),
            resolveTarget = {
                editableResolves += 1
                editable
            },
            onBeforeDispatch = {
                assertTrue("onBeforeDispatch must run before setText", editable.setTextCalls.isEmpty())
                editableBoundary += 1
            },
            wrap = { it },
            dispose = { editableDisposes += 1 },
        )
        assertEquals(SimpleResponse(detail = "set @4kj1bl (5 chars)"), replaced)
        assertEquals("hello", editable.currentText)
        assertEquals(1, editableResolves)
        assertEquals(1, editableBoundary)
        assertEquals(1, editableDisposes)

        val appended = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(ref = "@4kj1bl", text = "!", append = true),
            resolveTarget = { editable },
            onBeforeDispatch = { editableBoundary += 1 },
            wrap = { it },
            dispose = { editableDisposes += 1 },
        )
        assertEquals(SimpleResponse(detail = "appended @4kj1bl (1 chars)"), appended)
        assertEquals("hello!", editable.currentText)
        assertEquals(2, editableBoundary)
        assertEquals(2, editableDisposes)

        val cleared = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(ref = "@4kj1bl", text = "", append = false),
            resolveTarget = { editable },
            onBeforeDispatch = { editableBoundary += 1 },
            wrap = { it },
            dispose = { editableDisposes += 1 },
        )
        assertEquals(SimpleResponse(detail = "set @4kj1bl (0 chars)"), cleared)
        assertEquals("", editable.currentText)
        assertEquals(3, editableBoundary)
        assertEquals(3, editableDisposes)

        // 5. Direct executor entry wiring validates blank/malformed/unknown refs via refRegistry.
        val executor = HelperCommandExecutor(HelperAccessibilityService())
        expectError(ErrorCode.INVALID_ARGUMENT) {
            runBlocking { executor.execute(HelperCommand.SetText(ref = "  ", text = "hi")) }
        }
        expectError(ErrorCode.INVALID_ARGUMENT) {
            runBlocking { executor.execute(HelperCommand.SetText(ref = "not-a-ref", text = "hi")) }
        }
        expectError(ErrorCode.STALE_ELEMENT) {
            runBlocking { executor.execute(HelperCommand.SetText(ref = "@abc123", text = "hi")) }
        }
    }

    @Test
    fun `resolveClickTimeoutMs defaults to 0ms and clamps to 0 to 500ms`() {
        assertEquals(0L, HelperCommandExecutor.resolveClickTimeoutMs(null))
        assertEquals(0L, HelperCommandExecutor.resolveClickTimeoutMs(-100L))
        assertEquals(0L, HelperCommandExecutor.resolveClickTimeoutMs(0L))
        assertEquals(150L, HelperCommandExecutor.resolveClickTimeoutMs(150L))
        assertEquals(500L, HelperCommandExecutor.resolveClickTimeoutMs(500L))
        assertEquals(500L, HelperCommandExecutor.resolveClickTimeoutMs(1500L))
        assertEquals(500L, HelperCommandExecutor.resolveClickTimeoutMs(3000L))
    }

    @Test
    fun `executeClickElement validates duration_ms up front, formats tap vs timed detail, and always disposes`() = runBlocking {
        // 1. Out-of-range durationMs rejects before resolving target, clicking, or disposing.
        for (invalid in listOf(-1L, 0L, 39L, 10_001L)) {
            var resolves = 0
            var clicks = 0
            var disposes = 0
            try {
                HelperCommandExecutor.executeClickElement(
                    command = HelperCommand.ClickElement(ref = "@abc123", durationMs = invalid),
                    resolveTarget = { _, _ ->
                        resolves += 1
                        "node" to "@abc123 Button"
                    },
                    performClick = { _, _, _, _ ->
                        clicks += 1
                        10f to 20f
                    },
                    dispose = { disposes += 1 },
                )
                fail("Expected INVALID_ARGUMENT for duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals("duration_ms=$invalid", ErrorCode.INVALID_ARGUMENT, ex.code)
            }
            assertEquals("duration_ms=$invalid resolves", 0, resolves)
            assertEquals("duration_ms=$invalid clicks", 0, clicks)
            assertEquals("duration_ms=$invalid disposes", 0, disposes)
        }

        // 2. Timed press preserves exact duration, emits "pressed ... for Xms", and disposes once.
        for (validDuration in listOf(40L, 800L, 10_000L)) {
            val passedDurations = mutableListOf<Long?>()
            var disposes = 0
            val res = HelperCommandExecutor.executeClickElement(
                command = HelperCommand.ClickElement(ref = "@abc123", durationMs = validDuration, offsetX = 5f, offsetY = -3f),
                resolveTarget = { ref, _ -> "sel-$validDuration" to "$ref Button" },
                performClick = { _, durationMs, ox, oy ->
                    passedDurations += durationMs
                    assertEquals(5f, ox, 0.001f)
                    assertEquals(-3f, oy, 0.001f)
                    123.4f to 456.8f
                },
                dispose = { disposes += 1 },
            )
            assertEquals(listOf<Long?>(validDuration), passedDurations)
            assertEquals(SimpleResponse(detail = "pressed @abc123 Button at 123,456 for ${validDuration}ms"), res)
            assertEquals(1, disposes)
        }

        // 3. Omitted durationMs passes null (default 60ms tap), emits "clicked ...", and disposes once.
        val tapDurations = mutableListOf<Long?>()
        var tapDisposes = 0
        val tapRes = HelperCommandExecutor.executeClickElement(
            command = HelperCommand.ClickElement(ref = "@abc123"),
            resolveTarget = { ref, _ -> "tap-node" to "$ref Button" },
            performClick = { _, durationMs, _, _ ->
                tapDurations += durationMs
                50f to 60f
            },
            dispose = { tapDisposes += 1 },
        )
        assertEquals(listOf<Long?>(null), tapDurations)
        assertEquals(SimpleResponse(detail = "clicked @abc123 Button at 50,60"), tapRes)
        assertEquals(1, tapDisposes)

        // 4. Exception during performClick propagates and still calls dispose once.
        for (errCode in listOf(ErrorCode.INVALID_ARGUMENT, ErrorCode.TARGET_OCCLUDED)) {
            val disposed = mutableListOf<String>()
            try {
                HelperCommandExecutor.executeClickElement(
                    command = HelperCommand.ClickElement(ref = "@abc123", durationMs = 800L),
                    resolveTarget = { ref, _ -> "err-node-$errCode" to "$ref Button" },
                    performClick = { _, _, _, _ -> throw HelperCommandException(errCode, "boom") },
                    dispose = { disposed += it },
                )
                fail("Expected $errCode")
            } catch (ex: HelperCommandException) {
                assertEquals(errCode, ex.code)
            }
            assertEquals(listOf("err-node-$errCode"), disposed)
        }

        // 5. Direct executor entry rejects invalid durationMs for both ClickElement and ClickScreen.
        val executor = HelperCommandExecutor(HelperAccessibilityService())
        for (invalid in listOf(39L, 10_001L)) {
            try {
                executor.execute(HelperCommand.ClickElement(ref = "@abc123", durationMs = invalid))
                fail("Expected INVALID_ARGUMENT for ClickElement duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.INVALID_ARGUMENT, ex.code)
            }
            try {
                executor.execute(HelperCommand.ClickScreen(x = 10f, y = 20f, description = "Save", durationMs = invalid))
                fail("Expected INVALID_ARGUMENT for ClickScreen duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.INVALID_ARGUMENT, ex.code)
            }
        }
    }

    // ----- API < 30 screenshot -----

    @Test
    fun `screenshotImage rejects pre-R devices with SCREENSHOT_UNSUPPORTED`() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            val ex = expectError(ErrorCode.SCREENSHOT_UNSUPPORTED) {
                TreeDumper.screenshotImage(HelperAccessibilityService())
            }
            assertEquals("Accessibility screenshot requires Android 11 (API 30)+.", ex.message)
        }
    }

    // ----- event-driven executeWaitTransient -----

    @Test
    fun `executeWaitTransient supports contains, exact, regex, timeout flag and validation`() {
        runBlocking {
            var clock = 1_000L
            val matched = HelperCommandExecutor.executeWaitTransient(
                command = HelperCommand.WaitTransient(text = "保存成功|已保存", matchMode = MatchMode.REGEX, timeoutMs = 2_000L),
                awaitEvent = { timeout, predicate ->
                    assertEquals(2_000L, timeout)
                    clock += 75L
                    val ev = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_000L, pkg = "com.demo", text = "草稿已保存")
                    if (predicate(ev)) ev else null
                },
                nowMs = { clock },
            )
            assertEquals(
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "toast",
                    text = "草稿已保存",
                    elapsedMs = 75L,
                ),
                matched,
            )

            val timedOut = HelperCommandExecutor.executeWaitTransient(
                command = HelperCommand.WaitTransient(text = "已保存", matchMode = MatchMode.EXACT, timeoutMs = 500L),
                awaitEvent = { timeout, predicate ->
                    assertEquals(500L, timeout)
                    clock += 500L
                    val partial = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_000L, text = "草稿已保存")
                    assertFalse(predicate(partial))
                    null
                },
                nowMs = { clock },
            )
            assertFalse(timedOut.matched)
            assertTrue(timedOut.timedOut)
            assertNull(timedOut.kind)
            assertNull(timedOut.text)
            assertEquals(500L, timedOut.elapsedMs)

            // Default match_mode = CONTAINS and default timeout_ms = 3_000L.
            val defaultMatched = HelperCommandExecutor.executeWaitTransient(
                command = HelperCommand.WaitTransient(text = "保存"),
                awaitEvent = { timeout, predicate ->
                    assertEquals(3_000L, timeout)
                    clock += 30L
                    val unrelated = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_010L, text = "其他提示")
                    assertFalse(predicate(unrelated))
                    val ev = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_030L, pkg = "com.demo", text = "草稿已保存成功")
                    if (predicate(ev)) ev else null
                },
                nowMs = { clock },
            )
            assertEquals(
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "toast",
                    text = "草稿已保存成功",
                    elapsedMs = 30L,
                ),
                defaultMatched,
            )

            expectError(ErrorCode.INVALID_SELECTOR) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "   "),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.INVALID_SELECTOR) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "[unclosed", matchMode = MatchMode.REGEX),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.BAD_REQUEST) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "ok", timeoutMs = 99L),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.BAD_REQUEST) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "ok", timeoutMs = 0L),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.BAD_REQUEST) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "ok", timeoutMs = 6_000L),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
        }
    }

    @Test
    fun `scroll end-hold and drag duration bounds distinguish scroll from swipe`() {
        assertEquals(250L, HelperCommandExecutor.SCROLL_END_HOLD_MS)
        assertEquals(250L, HelperCommandExecutor.resolveDragDurationMs(null, holdEnd = false))
        assertEquals(1_000L, HelperCommandExecutor.resolveDragDurationMs(5_000L, holdEnd = false))
        assertEquals(50L, HelperCommandExecutor.resolveDragDurationMs(10L, holdEnd = false))
        assertEquals(400L, HelperCommandExecutor.resolveDragDurationMs(null, holdEnd = true))
        assertEquals(2_000L, HelperCommandExecutor.resolveDragDurationMs(5_000L, holdEnd = true))
        assertEquals(1_200L, HelperCommandExecutor.resolveDragDurationMs(1_200L, holdEnd = true))

        assertNull(HelperCommandExecutor.computeScrollHoldEndPoint(500f, 1200f, 500f, 1200f))

        // Vertical upward scroll (y1=1998 -> y2=758): nudges +1px back toward y1 -> (761, 759).
        val upHold = HelperCommandExecutor.computeScrollHoldEndPoint(761f, 1998f, 761f, 758f)!!
        assertEquals(761f, upHold.first, 0.001f)
        assertEquals(759f, upHold.second, 0.001f)

        // Sub-pixel scroll (0.5px): clamps step to distance so endpoint never overshoots start.
        val tinyHold = HelperCommandExecutor.computeScrollHoldEndPoint(200f, 800f, 200.5f, 800f)!!
        assertEquals(200f, tinyHold.first, 0.001f)
        assertEquals(800f, tinyHold.second, 0.001f)

        // Non-finite inputs return null safely; validateSwipeCoordinates rejects negative and non-finite coords.
        assertNull(HelperCommandExecutor.computeScrollHoldEndPoint(Float.NaN, 0f, 100f, 100f))
        assertNull(HelperCommandExecutor.computeScrollHoldEndPoint(0f, 0f, Float.POSITIVE_INFINITY, 100f))
        HelperCommandExecutor.validateSwipeCoordinates(0f, 0f, 100f, 200f)
        expectError(ErrorCode.BAD_REQUEST) {
            HelperCommandExecutor.validateSwipeCoordinates(-1f, 0f, 100f, 200f)
        }
        expectError(ErrorCode.BAD_REQUEST) {
            HelperCommandExecutor.validateSwipeCoordinates(0f, 0f, 100f, Float.NaN)
        }
    }
}
