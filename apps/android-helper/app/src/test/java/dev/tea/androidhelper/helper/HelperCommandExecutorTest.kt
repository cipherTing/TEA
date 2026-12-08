package dev.tea.androidhelper.helper

import android.os.Build
import dev.tea.androidhelper.helper.protocol.ElementSelector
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

    // ----- single-route applySetText -----

    @Test
    fun `applySetText rejects missing focus, non-editable nodes, and ACTION_SET_TEXT rejection without fallback`() {
        expectError(ErrorCode.NO_FOCUS) {
            HelperCommandExecutor.applySetText(focused = null, text = "abc", append = false)
        }

        val nonEditable = FakeSetTextTarget(isEditable = false, initialText = "old")
        expectError(ErrorCode.NOT_EDITABLE) {
            HelperCommandExecutor.applySetText(focused = nonEditable, text = "abc", append = false)
        }
        assertTrue(nonEditable.setTextCalls.isEmpty())

        val rejected = FakeSetTextTarget(isEditable = true, initialText = "old", setTextResult = false)
        expectError(ErrorCode.SET_TEXT_REJECTED) {
            HelperCommandExecutor.applySetText(focused = rejected, text = "abc", append = false)
        }
        assertEquals(listOf("abc"), rejected.setTextCalls)
    }

    @Test
    fun `applySetText replaces, appends, and clears atomically via ACTION_SET_TEXT`() {
        val node = FakeSetTextTarget(isEditable = true, initialText = "old")
        assertEquals(
            SimpleResponse(detail = "set (5 chars)"),
            HelperCommandExecutor.applySetText(focused = node, text = "hello", append = false),
        )
        assertEquals("hello", node.currentText)

        assertEquals(
            SimpleResponse(detail = "appended (6 chars)"),
            HelperCommandExecutor.applySetText(focused = node, text = " world", append = true),
        )
        assertEquals("hello world", node.currentText)

        assertEquals(
            SimpleResponse(detail = "set (0 chars)"),
            HelperCommandExecutor.applySetText(focused = node, text = "", append = false),
        )
        assertEquals("", node.currentText)
    }

    @Test
    fun `awaitEditableFocus waits up to timeoutMs for focus transition, disposes stale nodes, and honors zero timeout`() {
        runBlocking {
            // 1. Transitions from non-editable -> null -> editable before deadline
            var clock = 1_000L
            val stale = FakeSetTextTarget(isEditable = false, initialText = "")
            val ready = FakeSetTextTarget(isEditable = true, initialText = "")
            val sequence = ArrayDeque<FakeSetTextTarget?>(listOf(stale, null, ready))
            val disposed = mutableListOf<FakeSetTextTarget>()
            val slept = mutableListOf<Long>()

            val found = HelperCommandExecutor.awaitEditableFocus(
                timeoutMs = 2_500L,
                pollIntervalMs = 50L,
                nowMs = { clock },
                sleepMs = { ms ->
                    slept += ms
                    clock += ms
                },
                probe = { sequence.removeFirstOrNull() },
                isEditable = { it.isEditable },
                dispose = { disposed += it },
            )
            assertEquals(ready, found)
            assertEquals(listOf(stale), disposed)
            assertEquals(listOf(50L, 50L), slept)

            // 2. Immediate editable focus returns without sleeping
            var immediateSleeps = 0
            val immediate = HelperCommandExecutor.awaitEditableFocus(
                timeoutMs = 1_500L,
                nowMs = { 5_000L },
                sleepMs = { immediateSleeps += 1 },
                probe = { ready },
                isEditable = { it.isEditable },
            )
            assertEquals(ready, immediate)
            assertEquals(0, immediateSleeps)

            // 3. Timeout on permanently non-editable node returns last node so caller reports NOT_EDITABLE
            var t3 = 0L
            val stuck = FakeSetTextTarget(isEditable = false, initialText = "")
            val stuckRes = HelperCommandExecutor.awaitEditableFocus(
                timeoutMs = 120L,
                pollIntervalMs = 50L,
                nowMs = { t3 },
                sleepMs = { ms -> t3 += ms },
                probe = { stuck },
                isEditable = { it.isEditable },
            )
            assertEquals(stuck, stuckRes)
            assertEquals(120L, t3)
            expectError(ErrorCode.NOT_EDITABLE) {
                HelperCommandExecutor.applySetText(focused = stuckRes, text = "abc", append = false)
            }

            // 4. Timeout on missing focus returns null so caller reports NO_FOCUS
            var t4 = 0L
            val noneRes = HelperCommandExecutor.awaitEditableFocus<FakeSetTextTarget>(
                timeoutMs = 100L,
                pollIntervalMs = 50L,
                nowMs = { t4 },
                sleepMs = { ms -> t4 += ms },
                probe = { null },
                isEditable = { it.isEditable },
            )
            assertNull(noneRes)
            assertEquals(100L, t4)

            // 5. timeoutMs = 0 performs a single probe with zero sleep
            var zeroSleeps = 0
            val zeroRes = HelperCommandExecutor.awaitEditableFocus(
                timeoutMs = 0L,
                nowMs = { 0L },
                sleepMs = { zeroSleeps += 1 },
                probe = { stuck },
                isEditable = { it.isEditable },
            )
            assertEquals(stuck, zeroRes)
            assertEquals(0, zeroSleeps)
        }
    }

    @Test
    fun `completeTargetedSetText recovers when focus is null or on wrong field and reports accurate NO_FOCUS detail`() {
        val targetBox = BoundsBox(0, 100, 500, 200)
        val otherBox = BoundsBox(0, 400, 500, 500)

        // 1. focused == null -> direct recovery succeeds
        var recoveryCalls = 0
        val recoveredFromNull = HelperCommandExecutor.completeTargetedSetText<FakeSetTextTarget>(
            focused = null,
            focusedBox = null,
            targetBox = targetBox,
            text = "12345",
            append = false,
            tryDirectRecovery = {
                recoveryCalls += 1
                true
            },
            applyOnFocused = { fail("should not call applyOnFocused when focused is null"); SimpleResponse(detail = "") },
        )
        assertEquals(1, recoveryCalls)
        assertEquals(SimpleResponse(detail = "set (5 chars)"), recoveredFromNull)

        // 2. focused == null -> direct recovery fails -> accurate selector-present NO_FOCUS message
        val nullFail = expectError(ErrorCode.NO_FOCUS) {
            HelperCommandExecutor.completeTargetedSetText<FakeSetTextTarget>(
                focused = null,
                focusedBox = null,
                targetBox = targetBox,
                text = "12345",
                append = false,
                tryDirectRecovery = { false },
                applyOnFocused = { fail("unreachable"); SimpleResponse(detail = "") },
            )
        }
        assertEquals("Tapped target did not acquire input focus.", nullFail.message)
        assertFalse(nullFail.message.orEmpty().contains("pass a selector"))

        // 3. wrong field focused -> disposes stale node, direct recovery fails -> accurate detail
        val wrongNode = FakeSetTextTarget(isEditable = true, initialText = "")
        var wrongDisposed = false
        val wrongFail = expectError(ErrorCode.NO_FOCUS) {
            HelperCommandExecutor.completeTargetedSetText(
                focused = wrongNode,
                focusedBox = otherBox,
                targetBox = targetBox,
                text = "abc",
                append = true,
                tryDirectRecovery = { false },
                applyOnFocused = { fail("unreachable"); SimpleResponse(detail = "") },
                dispose = { wrongDisposed = true },
            )
        }
        assertTrue(wrongDisposed)
        assertEquals("Tapped target did not acquire input focus; focus remains on a different field.", wrongFail.message)

        // 4. matching field focused -> applies normally and disposes
        val okNode = FakeSetTextTarget(isEditable = true, initialText = "a")
        var okDisposed = false
        val okRes = HelperCommandExecutor.completeTargetedSetText(
            focused = okNode,
            focusedBox = targetBox,
            targetBox = targetBox,
            text = "b",
            append = true,
            tryDirectRecovery = { fail("should not invoke recovery"); false },
            applyOnFocused = { HelperCommandExecutor.applySetText(it, "b", append = true) },
            dispose = { okDisposed = true },
        )
        assertTrue(okDisposed)
        assertEquals("ab", okNode.currentText)
        assertEquals(SimpleResponse(detail = "appended (1 chars)"), okRes)
    }

    // ----- geometry & API < 30 screenshot -----

    @Test
    fun `pinch stays aligned with physical display dimensions`() {
        val pinch = HelperCommandExecutor.pinchCoords(
            width = 1080f,
            height = 2400f,
            scale = 8f,
            x = null,
            y = null,
        )
        assertEquals(540f, pinch.cx, 0.01f)
        assertEquals(1200f, pinch.cy, 0.01f)
        assertEquals(129.6f, pinch.r, 0.01f)
        assertEquals(508f, pinch.rEnd, 0.01f)
    }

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
    fun `resolveFindSelector merges command and selector includeSystemUi flags`() {
        val base = ElementSelector(text = "确定", anchorText = "设置", matchMode = MatchMode.EXACT, index = 1)
        assertEquals(
            base.copy(includeSystemUi = false),
            HelperCommandExecutor.resolveFindSelector(
                HelperCommand.FindElements(selector = base.copy(includeSystemUi = false), includeSystemUi = false),
            ),
        )
        assertEquals(
            base.copy(includeSystemUi = true),
            HelperCommandExecutor.resolveFindSelector(
                HelperCommand.FindElements(selector = base.copy(includeSystemUi = false), includeSystemUi = true),
            ),
        )
        assertEquals(
            base.copy(includeSystemUi = true),
            HelperCommandExecutor.resolveFindSelector(
                HelperCommand.FindElements(selector = base.copy(includeSystemUi = true), includeSystemUi = false),
            ),
        )
        assertEquals(
            base.copy(includeSystemUi = true),
            HelperCommandExecutor.resolveFindSelector(
                HelperCommand.FindElements(selector = base.copy(includeSystemUi = true), includeSystemUi = true),
            ),
        )
    }

    @Test
    fun `selectFindMatches returns empty list on zero matches and enforces index and limit`() {
        val plain = ElementSelector(text = "Missing")
        assertEquals(emptyList<String>(), HelperCommandExecutor.selectFindMatches(emptyList<String>(), plain, limit = 20))

        val indexedOnEmpty = ElementSelector(text = "Missing", index = 0)
        assertEquals(emptyList<String>(), HelperCommandExecutor.selectFindMatches(emptyList<String>(), indexedOnEmpty, limit = 20))

        assertEquals(
            listOf("a", "b"),
            HelperCommandExecutor.selectFindMatches(listOf("a", "b", "c"), plain, limit = 2),
        )
        assertEquals(
            listOf("b"),
            HelperCommandExecutor.selectFindMatches(listOf("a", "b", "c"), ElementSelector(text = "Item", index = 1), limit = 20),
        )

        expectError(ErrorCode.ELEMENT_INDEX_OUT_OF_RANGE) {
            HelperCommandExecutor.selectFindMatches(
                listOf("a", "b"),
                ElementSelector(text = "Item", index = 2),
                limit = 20,
            )
        }
    }
}
