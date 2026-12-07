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
