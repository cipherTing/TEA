package dev.tea.androidhelper.helper

import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TreeAndTransientTest {

    private fun node(
        fullClass: String = "android.widget.TextView",
        pkg: String? = "com.example.app",
        text: String? = null,
        desc: String? = null,
        id: String? = null,
        hint: String? = null,
        inputType: Int = 0,
        checkable: Boolean = false,
        checked: Boolean = false,
        clickable: Boolean = false,
        enabled: Boolean = true,
        focused: Boolean = false,
        focusable: Boolean = focused,
        longClickable: Boolean = false,
        password: Boolean = false,
        selected: Boolean = false,
        clipped: Boolean = false,
        clippedEdges: List<String> = emptyList(),
        offscreen: Boolean = false,
        offscreenDirection: String? = null,
        visibleToUser: Boolean = true,
        editable: Boolean = false,
        windowMeta: WindowMeta? = null,
        bounds: BoundsBox = BoundsBox(0, 0, 100, 50),
        children: List<UiNode> = emptyList(),
    ): UiNode = UiNode(
        packageName = pkg,
        fullClass = fullClass,
        text = text,
        contentDesc = desc,
        resourceId = id,
        hint = hint,
        inputType = inputType,
        checkable = checkable,
        checked = checked,
        clickable = clickable,
        enabled = enabled,
        focusable = focusable,
        focused = focused,
        longClickable = longClickable,
        password = password,
        selected = selected,
        bounds = bounds,
        clipped = clipped,
        clippedEdges = clippedEdges,
        offscreen = offscreen,
        offscreenDirection = offscreenDirection,
        visibleToUser = visibleToUser,
        editable = editable,
        windowMeta = windowMeta,
    ).also { it.children.addAll(children) }

    @Test
    fun `compact tree formats visible hierarchy, escapes quotes and drops offscreen subtrees by default`() {
        val list = node(
            fullClass = "androidx.recyclerview.widget.RecyclerView",
            id = "com.example.app:id/list",
            bounds = BoundsBox(0, 200, 1080, 2400),
            children = listOf(
                node(
                    text = "Line 1\n\"Quoted\"",
                    clickable = true,
                    bounds = BoundsBox(0, 220, 1080, 360),
                ),
                node(
                    text = "账号安全",
                    clickable = true,
                    bounds = BoundsBox.EMPTY,
                    offscreen = true,
                    offscreenDirection = "below",
                ),
                node(
                    desc = "退出登录",
                    clickable = true,
                    bounds = BoundsBox.EMPTY,
                    offscreen = true,
                    offscreenDirection = "below",
                ),
            ),
        )
        val save = node(
            fullClass = "android.widget.Button",
            text = "保存",
            id = "com.example.app:id/btn_save",
            clickable = true,
            enabled = false,
            bounds = BoundsBox(900, 80, 1040, 160),
        )
        val moreOptions = node(
            fullClass = "android.widget.ImageButton",
            desc = "More options",
            clickable = true,
            bounds = BoundsBox(980, 180, 1060, 260),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(save, moreOptions, list),
            includeInvisible = false,
        )
        assertTrue(rendered.startsWith("[1080x2400 rotation=0]\nd0 Button "))
        assertFalse(rendered.contains("[transient:"))
        assertFalse(rendered.contains("package="))
        assertFalse(rendered.contains("content-desc="))
        assertTrue(rendered.contains("""d0 Button app-id="com.example.app" text="保存" id="com.example.app:id/btn_save" clickable disabled [900,80][1040,160]"""))
        assertTrue(rendered.contains("""d0 ImageButton app-id="com.example.app" label="More options" clickable [980,180][1060,260]"""))
        assertTrue(rendered.contains("""d1 TextView text="Line 1\n\"Quoted\"" clickable [0,220][1080,360]"""))
        assertFalse(rendered.contains("... off-screen"))
        assertFalse(rendered.contains("账号安全"))
        assertFalse(rendered.contains("退出登录"))
        assertFalse(rendered.contains("<hierarchy"))
    }

    @Test
    fun `includeInvisible retains offscreen and non-visible nodes with explicit flags`() {
        val offscreen = node(
            text = "退出登录",
            clickable = true,
            bounds = BoundsBox.EMPTY,
            offscreen = true,
            offscreenDirection = "below",
        )
        val invisibleInBounds = node(
            text = "隐藏Tab",
            clickable = true,
            bounds = BoundsBox(0, 200, 500, 320),
            visibleToUser = false,
        )
        val bothInvisibleAndOffscreen = node(
            text = "隐藏屏外项",
            bounds = BoundsBox.EMPTY,
            offscreen = true,
            offscreenDirection = "right",
            visibleToUser = false,
        )
        val root = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = BoundsBox(0, 0, 1080, 2400),
            children = listOf(offscreen, invisibleInBounds, bothInvisibleAndOffscreen),
        )
        val defaultTree = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = false,
        )
        assertFalse(defaultTree.contains("退出登录"))
        assertFalse(defaultTree.contains("隐藏Tab"))
        assertFalse(defaultTree.contains("隐藏屏外项"))
        assertFalse(defaultTree.contains("... off-screen"))

        val expanded = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = true,
        )
        assertTrue(expanded, expanded.contains("""d1 TextView text="退出登录" clickable offscreen=below [0,0][0,0]"""))
        assertTrue(expanded, expanded.contains("""d1 TextView text="隐藏Tab" clickable invisible [0,200][500,320]"""))
        assertTrue(expanded, expanded.contains("""d1 TextView text="隐藏屏外项" invisible offscreen=right [0,0][0,0]"""))
        assertFalse(expanded.contains("... off-screen"))
    }

    @Test
    fun `transient buffer preserves typed epoch events, drains incrementally and expires old entries`() {
        val buffer = TransientBuffer(maxEntries = 4, ttlMs = 5_000L, dedupeWindowMs = 1_500L)
        buffer.record(TransientBuffer.KIND_TOAST, "  保存成功 \n ", nowUptimeMs = 1_000L, epochMs = 1_700_000_001_000L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_WINDOW_CHANGED, "com.demo.Dialog (\"提示\")", nowUptimeMs = 1_700L, epochMs = 1_700_000_001_700L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_KEYBOARD_SHOWN, "", nowUptimeMs = 1_800L, epochMs = 1_700_000_001_800L)
        buffer.record(TransientBuffer.KIND_KEYBOARD_HIDDEN, "", nowUptimeMs = 1_900L, epochMs = 1_700_000_001_900L)
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "验证码 1234", nowUptimeMs = 2_000L, epochMs = 1_700_000_002_000L, pkg = "com.sms")

        val drained = buffer.drainUnseen(nowUptimeMs = 2_100L)
        assertEquals(4, drained.size) // capped at maxEntries=4, oldest toast evicted
        assertEquals(
            listOf(
                HelperEventDto(TransientBuffer.KIND_WINDOW_CHANGED, 1_700_000_001_700L, "com.demo", "com.demo.Dialog (\"提示\")"),
                HelperEventDto(TransientBuffer.KIND_KEYBOARD_SHOWN, 1_700_000_001_800L, null, ""),
                HelperEventDto(TransientBuffer.KIND_KEYBOARD_HIDDEN, 1_700_000_001_900L, null, ""),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 1_700_000_002_000L, "com.sms", "验证码 1234"),
            ),
            drained,
        )
        assertEquals(emptyList<HelperEventDto>(), buffer.drainUnseen(nowUptimeMs = 2_200L))

        // After ttlMs (5_000ms), prior entries expire and only newly arrived events are drained.
        buffer.record(TransientBuffer.KIND_TOAST, "新提示", nowUptimeMs = 9_000L, epochMs = 1_700_000_009_000L, pkg = "com.demo")
        assertEquals(
            listOf(HelperEventDto(TransientBuffer.KIND_TOAST, 1_700_000_009_000L, "com.demo", "新提示")),
            buffer.drainUnseen(nowUptimeMs = 9_500L),
        )
    }

    @Test
    fun `transient buffer deduplicates echoes within 1_500ms, re-records after window, and delivers multi-package notifications`() {
        val buffer = TransientBuffer() // default dedupeWindowMs = 1_500L, maxEntries = 80

        // Record initial toast and notifications from multiple distinct packages.
        buffer.record(TransientBuffer.KIND_TOAST, "  保存成功 \n ", nowUptimeMs = 1_000L, epochMs = 10_000L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 1_100L, epochMs = 10_100L, pkg = "com.chat")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "加载完成", nowUptimeMs = 1_200L, epochMs = 10_200L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 1_300L, epochMs = 10_300L, pkg = "com.mail")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "验证码 9527", nowUptimeMs = 1_400L, epochMs = 10_400L, pkg = "com.sms")

        // Duplicate echoes within 1_500ms (including exact 1_500ms boundary) keep only 1 copy per (kind, pkg, text).
        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = 2_500L, epochMs = 11_500L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 2_600L, epochMs = 11_600L, pkg = "com.chat")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "加载完成", nowUptimeMs = 2_700L, epochMs = 11_700L, pkg = "com.demo")

        val firstDrain = buffer.drainUnseen(nowUptimeMs = 2_700L)
        assertEquals(
            listOf(
                HelperEventDto(TransientBuffer.KIND_TOAST, 10_000L, "com.demo", "保存成功"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_100L, "com.chat", "新消息"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_200L, "com.demo", "加载完成"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_300L, "com.mail", "新消息"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_400L, "com.sms", "验证码 9527"),
            ),
            firstDrain,
        )

        // After > dedupeWindowMs (without markActionBoundary), identical events are recorded again.
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "加载完成", nowUptimeMs = 2_701L, epochMs = 12_701L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 2_702L, epochMs = 12_702L, pkg = "com.chat")
        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = 2_703L, epochMs = 12_703L, pkg = "com.demo")

        val secondDrain = buffer.drainUnseen(nowUptimeMs = 2_800L)
        assertEquals(
            listOf(
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 12_701L, "com.demo", "加载完成"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 12_702L, "com.chat", "新消息"),
                HelperEventDto(TransientBuffer.KIND_TOAST, 12_703L, "com.demo", "保存成功"),
            ),
            secondDrain,
        )
    }

    @Test
    fun `transient buffer awaitMatch wakes immediately on matching toast or notification and respects action boundary`() = runBlocking {
        val buffer = TransientBuffer(dedupeWindowMs = 1_500L)
        var now = 1_000L

        // Pre-action toast should be ignored after markActionBoundary().
        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = now, epochMs = 10_000L, pkg = "com.demo")
        buffer.markActionBoundary()

        // Same text arriving asynchronously after a new action must NOT be swallowed by dedupeWindowMs.
        now = 1_400L
        val waiting = async {
            buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 1_500L) { it.text.contains("保存成功") }
        }
        delay(25L)
        // Non-waitable event (window_changed) must not wake the waiter.
        buffer.record(TransientBuffer.KIND_WINDOW_CHANGED, "保存成功", nowUptimeMs = 1_420L, epochMs = 10_420L, pkg = "com.demo")
        assertFalse(waiting.isCompleted)

        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = 1_450L, epochMs = 10_450L, pkg = "com.demo")
        val hit = waiting.await()
        assertEquals("toast", hit?.kind)
        assertEquals("保存成功", hit?.text)

        // Async notification (covering announcements, live-region updates, and system notifications) wakes waiter.
        buffer.markActionBoundary()
        now = 1_600L
        val waitingNotification = async {
            buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 1_500L) { it.text.contains("验证码") }
        }
        delay(25L)
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "验证码 1234", nowUptimeMs = 1_620L, epochMs = 10_620L, pkg = "com.sms")
        val notifHit = waitingNotification.await()
        assertEquals("notification", notifHit?.kind)
        assertEquals("验证码 1234", notifHit?.text)

        // Race guard: notification emitted right after action boundary before awaitMatch is called returns immediately.
        buffer.markActionBoundary()
        now = 2_000L
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "已复制链接", nowUptimeMs = 2_010L, epochMs = 11_010L, pkg = "com.demo")
        now = 2_050L
        val immediate = buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 500L) { it.text.contains("已复制") }
        assertEquals("notification", immediate?.kind)
        assertEquals("已复制链接", immediate?.text)

        // Timeout returns null cleanly.
        buffer.markActionBoundary()
        now = 3_000L
        val missed = buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 80L) { it.text.contains("不存在") }
        assertNull(missed)
    }

    @Test
    fun `transient buffer clear wakes in-flight awaitMatch with null cleanly without CancellationException`() = runBlocking {
        val buffer = TransientBuffer()
        val startedNanos = System.nanoTime()
        val waiting = async {
            buffer.awaitMatch(nowUptimeMs = { 1_000L }, timeoutMs = 5_000L) {
                it.text.contains("保存成功")
            }
        }
        delay(25L)
        assertFalse(waiting.isCompleted)

        buffer.clear()

        val result = waiting.await()
        val elapsedMs = (System.nanoTime() - startedNanos) / 1_000_000L
        assertNull(result)
        assertTrue("Expected clear() to wake waiter promptly, took ${elapsedMs}ms", elapsedMs < 2_000L)
    }

    @Test
    fun `window label formatter filters system chrome and layout noise while keeping dialogs`() {
        assertNull(TransientBuffer.formatWindowChangeLabel("com.android.systemui", "com.android.systemui.statusbar.phone.PhoneStatusBarView", null))
        assertNull(TransientBuffer.formatWindowChangeLabel("com.example.ime", "android.inputmethodservice.SoftInputWindow", null))
        assertNull(TransientBuffer.formatWindowChangeLabel("com.demo", "android.widget.FrameLayout", null))
        assertEquals(
            "com.android.permissioncontroller.GrantPermissionsActivity (\"允许录音？\")",
            TransientBuffer.formatWindowChangeLabel("com.android.permissioncontroller", "com.android.permissioncontroller.GrantPermissionsActivity", "允许录音？"),
        )
        assertEquals(
            "androidx.appcompat.app.AlertDialog",
            TransientBuffer.formatWindowChangeLabel("com.demo", "androidx.appcompat.app.AlertDialog", "androidx.appcompat.app.AlertDialog"),
        )
    }

    @Test
    fun `compact tree omits scroll flags and emits directional clipped and off-screen annotations`() {
        val wrapper = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = BoundsBox(0, 100, 1080, 2200),
            children = listOf(
                node(
                    fullClass = "androidx.recyclerview.widget.RecyclerView",
                    clickable = false,
                    focusable = false,
                    bounds = BoundsBox(0, 100, 1080, 2200),
                    children = listOf(
                        node(
                            fullClass = "android.widget.ImageView",
                            clickable = true,
                            clipped = true,
                            clippedEdges = listOf("right"),
                            bounds = BoundsBox(980, 810, 1080, 890),
                        ),
                        node(
                            text = "半露出项",
                            clipped = true,
                            clippedEdges = listOf("bottom"),
                            bounds = BoundsBox(20, 2140, 600, 2200),
                        ),
                        node(
                            text = "屏下评论",
                            bounds = BoundsBox.EMPTY,
                            offscreenDirection = "below",
                        ),
                        node(
                            text = "右侧入口",
                            bounds = BoundsBox.EMPTY,
                            offscreenDirection = "right",
                        ),
                    ),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(wrapper),
            includeInvisible = false,
        )
        assertFalse(rendered.contains("scroll="))
        assertFalse(rendered.contains("scrollable"))
        assertFalse(rendered.contains("RecyclerView"))
        assertTrue(rendered.contains("ImageView clickable clipped=right [980,810][1080,890]"))
        assertTrue(rendered.contains("""TextView text="半露出项" clipped=bottom [20,2140][600,2200]"""))
        assertFalse(rendered.contains("... off-screen"))
        assertFalse(rendered.contains("屏下评论"))
        assertFalse(rendered.contains("右侧入口"))
        assertFalse(rendered.contains("occluded-by="))

        val expanded = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(wrapper),
            includeInvisible = true,
        )
        assertTrue(expanded, expanded.contains("""TextView text="屏下评论" offscreen=below [0,0][0,0]"""))
        assertTrue(expanded, expanded.contains("""TextView text="右侧入口" offscreen=right [0,0][0,0]"""))
    }

    @Test
    fun `emits objective window headers only for multi-window dumps without overlay token`() {
        val screen = BoundsBox(0, 0, 1268, 2756)
        val normalRoot = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = screen,
            windowMeta = WindowMeta("app", 1, screen, focused = false),
            children = listOf(node(text = "主界面", bounds = BoundsBox(20, 200, 300, 260))),
        )
        val normalRendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(normalRoot),
            includeInvisible = false,
        )
        assertFalse(normalRendered.contains("[window "))

        // Single partial window still omits window header (no heuristic overlay trigger).
        val dialogBounds = BoundsBox(611, 279, 1113, 416)
        val dialogRoot = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = dialogBounds,
            windowMeta = WindowMeta("app", 22, dialogBounds, focused = true),
            children = listOf(node(text = "歌曲使用非官方伴奏", bounds = dialogBounds)),
        )
        val singleDialogRendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(dialogRoot),
            includeInvisible = false,
        )
        assertFalse(singleDialogRendered.contains("[window "))
        assertFalse(singleDialogRendered.contains("overlay"))

        val statusBarBounds = BoundsBox(0, 0, 1268, 156)
        val statusBarRoot = node(
            fullClass = "android.widget.FrameLayout",
            pkg = "com.android.systemui",
            bounds = statusBarBounds,
            windowMeta = WindowMeta("system", 30, statusBarBounds, focused = false),
            children = listOf(node(pkg = "com.android.systemui", text = "16:00", bounds = BoundsBox(40, 20, 180, 120))),
        )
        val multiRendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(statusBarRoot, dialogRoot, normalRoot),
            includeInvisible = false,
        )
        val statusIdx = multiRendered.indexOf("[window type=system layer=30 bounds=[0,0][1268,156]]\n")
        val dialogIdx = multiRendered.indexOf("[window type=app layer=22 bounds=[611,279][1113,416] focused]\n")
        val mainIdx = multiRendered.indexOf("[window type=app layer=1 bounds=[0,0][1268,2756]]\n")
        assertTrue(statusIdx >= 0 && dialogIdx > statusIdx && mainIdx > dialogIdx)
        assertTrue(multiRendered.contains("""text="16:00""""))
        assertFalse(multiRendered.contains("overlay"))
        assertFalse(multiRendered.contains("[transient:"))
    }

    @Test
    fun `shouldIncludeWindowForInspection uses focus semantics for system windows and always excludes accessibility overlays`() {
        // TYPE_APPLICATION: always included (focused, unfocused, dialogs) regardless of includeSystem.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_APPLICATION, isFocused = true, isActive = true, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_APPLICATION, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_APPLICATION, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_INPUT_METHOD: always included regardless of focus or includeSystem.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_INPUT_METHOD, isFocused = true, isActive = true, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_INPUT_METHOD, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_INPUT_METHOD, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_SPLIT_SCREEN_DIVIDER: always included.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_SYSTEM: kept when focused or active; excluded when neither if includeSystem=false; kept when includeSystem=true.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = true, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = false, isActive = true, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = true, isActive = true, includeSystem = false))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_ACCESSIBILITY_OVERLAY: always excluded even when focused/active or includeSystem=true.
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = false, isActive = false, includeSystem = false))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = true, isActive = true, includeSystem = false))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = false, isActive = false, includeSystem = true))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = true, isActive = true, includeSystem = true))
    }

    @Test
    fun `selectAndSortWindowsForInspection orders descending by layer and filters system overlays`() {
        data class FakeWin(
            val name: String,
            val type: Int,
            val focused: Boolean,
            val active: Boolean,
            val layer: Int,
        )

        val windows = listOf(
            FakeWin("main", AccessibilityWindowInfo.TYPE_APPLICATION, focused = false, active = false, layer = 1),
            FakeWin("dialog", AccessibilityWindowInfo.TYPE_APPLICATION, focused = true, active = true, layer = 22),
            FakeWin("ime", AccessibilityWindowInfo.TYPE_INPUT_METHOD, focused = false, active = false, layer = 25),
            FakeWin("activeSys", AccessibilityWindowInfo.TYPE_SYSTEM, focused = false, active = true, layer = 26),
            FakeWin("focusedSys", AccessibilityWindowInfo.TYPE_SYSTEM, focused = true, active = false, layer = 28),
            FakeWin("statusBar", AccessibilityWindowInfo.TYPE_SYSTEM, focused = false, active = false, layer = 30),
            FakeWin("a11y", AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, focused = true, active = true, layer = 99),
        )

        val defaultSelected = selectAndSortWindowsForInspection(
            windows = windows,
            includeSystem = false,
            typeOf = { it.type },
            isFocusedOf = { it.focused },
            isActiveOf = { it.active },
            layerOf = { it.layer },
        ).map { it.name }
        assertEquals(listOf("focusedSys", "activeSys", "ime", "dialog", "main"), defaultSelected)

        val withSystemSelected = selectAndSortWindowsForInspection(
            windows = windows,
            includeSystem = true,
            typeOf = { it.type },
            isFocusedOf = { it.focused },
            isActiveOf = { it.active },
            layerOf = { it.layer },
        ).map { it.name }
        assertEquals(listOf("statusBar", "focusedSys", "activeSys", "ime", "dialog", "main"), withSystemSelected)

        // D2 fallback: non-empty raw windows all filtered/empty -> falls back to active root.
        val filteredOutOnly = selectAndSortWindowsForInspection(
            windows = listOf(
                FakeWin("statusBar", AccessibilityWindowInfo.TYPE_SYSTEM, focused = false, active = false, layer = 30),
                FakeWin("a11y", AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, focused = true, active = true, layer = 99),
            ),
            includeSystem = false,
            typeOf = { it.type },
            isFocusedOf = { it.focused },
            isActiveOf = { it.active },
            layerOf = { it.layer },
        )
        assertTrue(filteredOutOnly.isEmpty())
    }

    @Test
    fun `computeClippedEdges reports partial edges and full off-screen direction`() {
        val clip = BoundsBox(0, 100, 1080, 2200)
        assertEquals(listOf("bottom") to null, computeClippedEdges(BoundsBox(20, 2100, 500, 2300), clip))
        assertEquals(listOf("top", "right") to null, computeClippedEdges(BoundsBox(900, 50, 1200, 300), clip))
        assertEquals(emptyList<String>() to "below", computeClippedEdges(BoundsBox(20, 2250, 500, 2400), clip))
        assertEquals(emptyList<String>() to "above", computeClippedEdges(BoundsBox(20, 0, 500, 90), clip))
        assertEquals(emptyList<String>() to "right", computeClippedEdges(BoundsBox(1100, 300, 1300, 500), clip))
        assertEquals(emptyList<String>() to "left", computeClippedEdges(BoundsBox(-200, 300, -10, 500), clip))
    }

    @Test
    fun `hoists clipped empty wrapper containers while preserving clipped flags on semantic children`() {
        val root = node(
            fullClass = "android.view.ViewGroup",
            clipped = false,
            bounds = BoundsBox(0, 0, 1268, 2756),
            children = listOf(
                node(
                    fullClass = "android.widget.FrameLayout",
                    clipped = true,
                    bounds = BoundsBox(4, 0, 1268, 2704),
                    children = listOf(
                        node(
                            fullClass = "android.widget.LinearLayout",
                            clipped = true,
                            bounds = BoundsBox(4, 0, 1268, 2704),
                            children = listOf(
                                node(
                                    fullClass = "android.widget.TextView",
                                    text = "下一步",
                                    clickable = true,
                                    clipped = true,
                                    bounds = BoundsBox(85, 715, 1183, 851),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = true,
        )
        assertTrue(rendered.contains("d0 ViewGroup"))
        assertFalse(rendered.contains("FrameLayout"))
        assertFalse(rendered.contains("LinearLayout"))
        assertTrue(rendered.contains("""d1 TextView text="下一步" clickable clipped [85,715][1183,851]"""))
    }

    @Test
    fun `resolvePhysicalDisplaySize throws DISPLAY_METRICS_UNAVAILABLE instead of faking bounds`() {
        val ok = TreeDumper.resolvePhysicalDisplaySize(sdkInt = 30) { api30 ->
            assertTrue(api30)
            1268 to 2756
        }
        assertEquals(1268 to 2756, ok)

        val okLegacy = TreeDumper.resolvePhysicalDisplaySize(sdkInt = 28) { api30 ->
            assertFalse(api30)
            1080 to 1920
        }
        assertEquals(1080 to 1920, okLegacy)

        for (badRead in listOf<() -> Pair<Int, Int>?>(
            { null },
            { 0 to 2400 },
            { throw IllegalStateException("window manager dead") },
        )) {
            try {
                TreeDumper.resolvePhysicalDisplaySize(sdkInt = 30) { badRead() }
                fail("expected DISPLAY_METRICS_UNAVAILABLE")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.DISPLAY_METRICS_UNAVAILABLE, ex.code)
            }
        }
    }

    @Test
    fun `surfaceRotationToDegrees maps Android Surface rotation enum to degrees`() {
        assertEquals(0, TreeDumper.surfaceRotationToDegrees(0))
        assertEquals(90, TreeDumper.surfaceRotationToDegrees(1))
        assertEquals(180, TreeDumper.surfaceRotationToDegrees(2))
        assertEquals(270, TreeDumper.surfaceRotationToDegrees(3))
        assertEquals(0, TreeDumper.surfaceRotationToDegrees(-1))
        assertEquals(0, TreeDumper.surfaceRotationToDegrees(99))
    }

    @Test
    fun `compact tree deduplicates identical-bounds ghost nodes within a window while preserving distinct positions, classes, semantics, off-screen items, and cross-window nodes`() {
        val sharedBounds = BoundsBox(100, 500, 980, 620)
        val secondBounds = BoundsBox(100, 700, 980, 820)
        val screen = BoundsBox(0, 0, 1080, 2400)

        val win1 = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = screen,
            windowMeta = WindowMeta("app", 1, screen, focused = false),
            children = listOf(
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                ),
                // Exact ghost duplicate in same window with a non-duplicate child that must be hoisted.
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                    children = listOf(
                        node(
                            fullClass = "android.widget.ImageView",
                            desc = "badge",
                            bounds = BoundsBox(920, 510, 960, 550),
                        ),
                    ),
                ),
                // Same text/class/id at distinct bounds -> must stay untouched.
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = secondBounds,
                ),
                // Different widget class at exact same bounds -> must stay untouched.
                node(
                    fullClass = "android.widget.Button",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                ),
                // Two off-screen items with identical text and empty bounds -> must NOT collapse.
                node(
                    fullClass = "android.widget.TextView",
                    text = "更多",
                    bounds = BoundsBox.EMPTY,
                    offscreenDirection = "below",
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "更多",
                    bounds = BoundsBox.EMPTY,
                    offscreenDirection = "below",
                ),
            ),
        )

        // Different window containing the exact same class/text/id/bounds -> must NOT collapse across windows.
        val win2 = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = BoundsBox(50, 400, 1030, 900),
            windowMeta = WindowMeta("app", 20, BoundsBox(50, 400, 1030, 900), focused = true),
            children = listOf(
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                ),
            ),
        )

        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(win2, win1),
            includeInvisible = true,
        )

        // TextView text="登录" at [100,500][980,620] appears ONCE in win2 and ONCE in win1 (ghost dropped -> total 2).
        val targetLine = """d1 TextView text="登录" id="com.example.app:id/login" clickable [100,500][980,620]"""
        assertEquals(2, rendered.lines().count { it == targetLine })
        // Hoisted non-duplicate child from dropped ghost node survives.
        assertTrue(rendered.contains("""d1 ImageView label="badge" [920,510][960,550]"""))
        // Distinct-position node with identical text survives.
        assertTrue(rendered.contains("""d1 TextView text="登录" id="com.example.app:id/login" clickable [100,700][980,820]"""))
        // Different widget class at identical bounds survives.
        assertTrue(rendered.contains("""d1 Button text="登录" id="com.example.app:id/login" clickable [100,500][980,620]"""))
        // Off-screen empty-bounds nodes are not collapsed into each other under includeInvisible=true.
        val offscreenLine = """d1 TextView text="更多" offscreen=below [0,0][0,0]"""
        assertEquals(2, rendered.lines().count { it == offscreenLine })
    }

    @Test
    fun `preserves long transient text, window title, and off-screen caption verbatim without truncation`() {
        val longToast = "t".repeat(250)
        val buffer = TransientBuffer()
        buffer.record(TransientBuffer.KIND_TOAST, longToast, nowUptimeMs = 1_000L, epochMs = 10_000L, pkg = "com.demo")
        val drained = buffer.drainUnseen(nowUptimeMs = 1_100L)
        assertEquals(1, drained.size)
        assertEquals(longToast, drained.single().text)
        assertFalse(drained.single().text.endsWith("…"))

        val longTitle = "DialogTitle-" + "x".repeat(80)
        val formattedWindow = TransientBuffer.formatWindowChangeLabel(
            "com.demo",
            "com.demo.ConfirmDialog",
            longTitle,
        )
        assertEquals("""com.demo.ConfirmDialog ("$longTitle")""", formattedWindow)
        assertFalse(formattedWindow!!.contains("…"))

        val longCaption = "OffscreenRow-" + "y".repeat(70)
        val list = node(
            fullClass = "androidx.recyclerview.widget.RecyclerView",
            bounds = BoundsBox(0, 100, 1080, 2200),
            children = listOf(
                node(text = "Visible", bounds = BoundsBox(0, 120, 1080, 240)),
                node(text = longCaption, bounds = BoundsBox.EMPTY, offscreen = true, offscreenDirection = "below"),
            ),
        )
        val defaultRendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(list),
            includeInvisible = false,
        )
        assertFalse(defaultRendered.contains("... off-screen"))
        assertFalse(defaultRendered.contains(longCaption))

        val expandedRendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(list),
            includeInvisible = true,
        )
        assertTrue(expandedRendered.contains("""TextView text="$longCaption" offscreen=below [0,0][0,0]"""))
        assertFalse(expandedRendered.contains("…"))
    }

    @Test
    fun `compact tree preserves clickable container children without synthetic Icon merging`() {
        val buttonContainer = node(
            fullClass = "android.widget.LinearLayout",
            clickable = true,
            bounds = BoundsBox(40, 200, 440, 320),
            children = listOf(
                node(
                    fullClass = "android.widget.ImageView",
                    bounds = BoundsBox(60, 220, 120, 280),
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "Settings",
                    bounds = BoundsBox(140, 220, 400, 280),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(buttonContainer),
            includeInvisible = false,
        )
        assertFalse(rendered.contains("[Icon]"))
        assertTrue(rendered.contains("d1 ImageView [60,220][120,280]"))
        assertTrue(rendered.contains("""d1 TextView text="Settings" [140,220][400,280]"""))
    }

    @Test
    fun `isSemanticEmpty preserves containers carrying resourceId, hint, inputType, or state flags while hoisting blank wrappers`() {
        val blankWrapper = node(fullClass = "android.widget.FrameLayout", bounds = BoundsBox(0, 0, 1080, 2400))
        assertTrue(TreeDumper.isSemanticEmpty(blankWrapper))

        val semanticNodes = listOf(
            node(fullClass = "androidx.recyclerview.widget.RecyclerView", id = "com.example.app:id/feed"),
            node(fullClass = "android.widget.FrameLayout", hint = "Search"),
            node(fullClass = "android.widget.FrameLayout", inputType = 1),
            node(fullClass = "android.widget.FrameLayout", editable = true),
            node(fullClass = "android.widget.FrameLayout", checkable = true),
            node(fullClass = "android.widget.FrameLayout", checked = true),
            node(fullClass = "android.widget.FrameLayout", enabled = false),
            node(fullClass = "android.widget.FrameLayout", focused = true, focusable = false),
            node(fullClass = "android.widget.FrameLayout", password = true),
            node(fullClass = "android.widget.FrameLayout", selected = true),
        )
        for (semantic in semanticNodes) {
            assertFalse("Expected semantic node to be preserved: ${semantic.fullClass}", TreeDumper.isSemanticEmpty(semantic))
        }

        val root = node(
            fullClass = "android.view.ViewGroup",
            bounds = BoundsBox(0, 0, 1080, 2400),
            children = listOf(
                node(
                    fullClass = "android.widget.LinearLayout",
                    bounds = BoundsBox(0, 100, 1080, 2200),
                    children = listOf(
                        node(
                            fullClass = "androidx.recyclerview.widget.RecyclerView",
                            id = "com.example.app:id/feed",
                            bounds = BoundsBox(0, 100, 1080, 2200),
                            children = listOf(
                                node(
                                    fullClass = "android.widget.FrameLayout",
                                    selected = true,
                                    bounds = BoundsBox(0, 120, 1080, 260),
                                    children = listOf(
                                        node(text = "Item 1", bounds = BoundsBox(20, 140, 400, 240)),
                                    ),
                                ),
                                node(
                                    fullClass = "android.view.View",
                                    editable = true,
                                    bounds = BoundsBox(20, 280, 900, 380),
                                    children = listOf(
                                        node(text = "Nested", bounds = BoundsBox(40, 300, 300, 360)),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = false,
        )
        assertFalse(rendered.contains("LinearLayout"))
        assertTrue(rendered.contains("""d1 RecyclerView id="com.example.app:id/feed" [0,100][1080,2200]"""))
        assertTrue(rendered.contains("""d2 FrameLayout selected [0,120][1080,260]"""))
        assertTrue(rendered.contains("""d3 TextView text="Item 1" [20,140][400,240]"""))
        assertTrue(rendered.contains("""d2 View [20,280][900,380]"""))
        assertTrue(rendered.contains("""d3 TextView text="Nested" [40,300][300,360]"""))
    }

    @Test
    fun `compact tree preserves overlapping anonymous ImageView siblings with identical bounds`() {
        val shared = BoundsBox(40, 40, 120, 120)
        val root = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = BoundsBox(0, 0, 1080, 2400),
            children = listOf(
                node(fullClass = "android.widget.ImageView", bounds = shared),
                node(fullClass = "android.widget.ImageView", bounds = shared),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = false,
        )
        assertEquals(2, rendered.lines().count { it == "d1 ImageView [40,40][120,120]" })
    }

    @Test
    fun `includeInvisible formats bare offscreen when direction is null and omits unmeasured 0x0 nodes in default mode`() {
        val empty = BoundsBox(0, 0, 0, 0)
        val root = node(
            fullClass = "android.widget.FrameLayout",
            bounds = BoundsBox(0, 0, 1080, 2400),
            children = listOf(
                node(
                    fullClass = "android.widget.TextView",
                    text = "Bare Offscreen",
                    bounds = empty,
                    offscreen = true,
                    offscreenDirection = null,
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "Unmeasured",
                    bounds = empty,
                    offscreen = false,
                    clipped = false,
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "Visible",
                    bounds = BoundsBox(20, 100, 200, 160),
                ),
            ),
        )
        val defaultTree = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = false,
        )
        assertTrue(defaultTree.contains("""text="Visible""""))
        assertFalse(defaultTree.contains("Bare Offscreen"))
        assertFalse(defaultTree.contains("Unmeasured"))

        val withInv = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = true,
        )
        assertTrue("Expected bare offscreen token when direction is null:\n$withInv", withInv.contains("""d1 TextView text="Bare Offscreen" offscreen [0,0][0,0]"""))
        assertTrue("Expected unmeasured 0x0 node emitted under includeInvisible=true:\n$withInv", withInv.contains("""d1 TextView text="Unmeasured" [0,0][0,0]"""))
    }

    @Test
    fun `ghost deduplication separates invisible and visible nodes at identical bounds under includeInvisible`() {
        val shared = BoundsBox(100, 400, 980, 520)
        val root = node(
            fullClass = "android.widget.FrameLayout",
            bounds = BoundsBox(0, 0, 1080, 2400),
            children = listOf(
                node(
                    fullClass = "android.widget.TextView",
                    text = "唱歌",
                    id = "com.example.app:id/tab_sing",
                    clickable = true,
                    visibleToUser = false,
                    bounds = shared,
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "唱歌",
                    id = "com.example.app:id/tab_sing",
                    clickable = true,
                    visibleToUser = true,
                    bounds = shared,
                ),
                // Second identical invisible ghost still collapses against the first invisible node.
                node(
                    fullClass = "android.widget.TextView",
                    text = "唱歌",
                    id = "com.example.app:id/tab_sing",
                    clickable = true,
                    visibleToUser = false,
                    bounds = shared,
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            includeInvisible = true,
        )
        val visibleLine = """d1 TextView text="唱歌" id="com.example.app:id/tab_sing" clickable [100,400][980,520]"""
        val invisibleLine = """d1 TextView text="唱歌" id="com.example.app:id/tab_sing" clickable invisible [100,400][980,520]"""
        assertEquals("Visible node must not be shadowed by earlier invisible node:\n$rendered", 1, rendered.lines().count { it == visibleLine })
        assertEquals("Duplicate invisible nodes still collapse:\n$rendered", 1, rendered.lines().count { it == invisibleLine })
    }

    @Test
    fun `assignStableWindowIds maps window ids stably with fallback and collision disambiguation`() {
        val box = BoundsBox(0, 0, 1080, 2400)
        val metas = listOf(
            WindowMeta("app", 22, box, focused = true),
            WindowMeta("app", 1, box, focused = false),
            WindowMeta("system", 30, BoundsBox(0, 0, 1080, 100), focused = false),
            WindowMeta("system", 30, BoundsBox(0, 2300, 1080, 2400), focused = false),
            WindowMeta("ime", 25, BoundsBox(0, 1500, 1080, 2400), focused = false),
        )
        val assigned = TreeDumper.assignStableWindowIds(metas, listOf(42, 17, -1, -1, 42))
        assertEquals(listOf("w42", "w17", "w_system_30", "w_system_30_2", "w42_2"), assigned.map { it.id })
    }

    @Test
    fun `shouldExpandWindow auto-expands focused system windows and filters non-matching windows`() {
        val box = BoundsBox(0, 0, 1080, 2400)
        val appPopup = WindowMeta("app", 22, box, focused = true, id = "w22")
        val appMain = WindowMeta("app", 1, box, focused = false, id = "w1")
        val ime = WindowMeta("ime", 25, box, focused = false, id = "w25")
        val focusedSys = WindowMeta("system", 40, box, focused = true, id = "w40")
        val statusBar = WindowMeta("system", 30, box, focused = false, id = "w30")

        // No filter -> expand all.
        assertTrue(TreeDumper.shouldExpandWindow(appPopup, null))
        assertTrue(TreeDumper.shouldExpandWindow(appMain, null))
        assertTrue(TreeDumper.shouldExpandWindow(ime, null))
        assertTrue(TreeDumper.shouldExpandWindow(focusedSys, null))
        assertTrue(TreeDumper.shouldExpandWindow(statusBar, null))

        // Filter targeting w1 -> expands w1 and focusedSys only.
        val filter = setOf("w1")
        assertFalse(TreeDumper.shouldExpandWindow(appPopup, filter))
        assertTrue(TreeDumper.shouldExpandWindow(appMain, filter))
        assertFalse(TreeDumper.shouldExpandWindow(ime, filter))
        assertTrue(TreeDumper.shouldExpandWindow(focusedSys, filter))
        assertFalse(TreeDumper.shouldExpandWindow(statusBar, filter))
    }

    @Test
    fun testMeasuredWindowBoundsAndVisibleDescendants() {
        val screen = BoundsBox(0, 0, 1206, 2622)
        val point = BoundsBox(66, 450, 66, 450)
        val line = BoundsBox(10, 20, 10, 50)
        assertEquals(point, measuredWindowBounds(point, screen))
        assertEquals(line, measuredWindowBounds(line, screen))
        assertNull(measuredWindowBounds(null, screen))
        assertNull(measuredWindowBounds(BoundsBox(20, 30, 10, 35), screen))
        assertEquals(BoundsBox.EMPTY, measuredWindowBounds(BoundsBox(1400, 0, 1500, 45), screen))
        assertEquals(BoundsBox(0, 2, 5, 10), measuredWindowBounds(BoundsBox(-5, 2, 5, 10), screen))
        val overlay = WindowMeta("app", 2, point, focused = false, id = "w2")
        val unknown = WindowMeta("app", 1, null, focused = true, id = "w1", filtered = true)
        val root = node(
            fullClass = "android.widget.FrameLayout", bounds = point, windowMeta = overlay,
            children = listOf(node(text = "Icon", bounds = BoundsBox(0, 330, 144, 468))),
        )
        val tree = TreeDumper.renderPreparedWindowEntries(
            width = screen.width, height = screen.height, rotation = 0,
            entries = listOf(WindowDumpEntry(overlay, root), WindowDumpEntry(unknown, null)),
            forceWindowHeaders = true,
        )
        assertTrue(tree, tree.contains("[window id=w2 type=app layer=2 bounds=[66,450][66,450]]"))
        assertTrue(tree, tree.contains(" [66,450][66,450]\n"))
        assertTrue(tree, tree.contains("text=\"Icon\""))
        assertTrue(tree, tree.contains("[window id=w1 type=app layer=1 focused filtered]"))
    }

    @Test
    fun `window entries emit stable id headers for multi-window and filtered dumps while keeping single-window header-free`() {
        val screen = BoundsBox(0, 0, 1268, 2756)
        val popupBounds = BoundsBox(120, 900, 1148, 1600)
        val mainMeta = WindowMeta("app", 1, screen, focused = false, id = "w101")
        val popupMeta = WindowMeta("app", 22, popupBounds, focused = true, id = "w205")

        val mainRoot = node(
            fullClass = "android.widget.FrameLayout",
            bounds = screen,
            windowMeta = mainMeta,
            children = listOf(node(text = "主页面", bounds = BoundsBox(40, 200, 400, 280))),
        )
        val popupRoot = node(
            fullClass = "android.widget.FrameLayout",
            bounds = popupBounds,
            windowMeta = popupMeta,
            children = listOf(node(text = "退出房间", bounds = BoundsBox(200, 1100, 600, 1200))),
        )

        // Single window without filter -> no window header.
        val singleUnfiltered = TreeDumper.renderPreparedWindowEntries(
            width = 1268,
            height = 2756,
            rotation = 0,
            entries = listOf(WindowDumpEntry(mainMeta, mainRoot)),
            forceWindowHeaders = false,
        )
        assertFalse(singleUnfiltered.contains("[window "))
        assertTrue(singleUnfiltered.contains("""text="主页面""""))

        // Single window with explicit filter -> emits header with id.
        val singleFilteredMatch = TreeDumper.renderPreparedWindowEntries(
            width = 1268,
            height = 2756,
            rotation = 0,
            entries = listOf(WindowDumpEntry(mainMeta, mainRoot)),
            forceWindowHeaders = true,
        )
        assertTrue(singleFilteredMatch.contains("[window id=w101 type=app layer=1 bounds=[0,0][1268,2756]]\n"))

        // Multi-window unfiltered -> emits id=w... headers for every window.
        val multiUnfiltered = TreeDumper.renderPreparedWindowEntries(
            width = 1268,
            height = 2756,
            rotation = 0,
            entries = listOf(
                WindowDumpEntry(popupMeta, popupRoot),
                WindowDumpEntry(mainMeta, mainRoot),
            ),
            forceWindowHeaders = false,
        )
        assertTrue(multiUnfiltered.contains("[window id=w205 type=app layer=22 bounds=[120,900][1148,1600] focused]\n"))
        assertTrue(multiUnfiltered.contains("[window id=w101 type=app layer=1 bounds=[0,0][1268,2756]]\n"))
        assertTrue(multiUnfiltered.contains("""text="退出房间""""))
        assertTrue(multiUnfiltered.contains("""text="主页面""""))

        // Filtered dump -> non-matching window renders placeholder header only with `filtered`, zero children.
        val filteredDump = TreeDumper.renderPreparedWindowEntries(
            width = 1268,
            height = 2756,
            rotation = 0,
            entries = listOf(
                WindowDumpEntry(popupMeta, popupRoot),
                WindowDumpEntry(mainMeta.copy(filtered = true), root = null),
            ),
            forceWindowHeaders = true,
        )
        assertTrue(filteredDump.contains("[window id=w205 type=app layer=22 bounds=[120,900][1148,1600] focused]\n"))
        assertTrue(filteredDump.contains("""text="退出房间""""))
        assertTrue(filteredDump.contains("[window id=w101 type=app layer=1 bounds=[0,0][1268,2756] filtered]"))
        assertFalse(filteredDump.contains("主页面"))

        // All windows filtered out (e.g. stale window ID) -> placeholder headers only, zero nodes.
        val allFilteredDump = TreeDumper.renderPreparedWindowEntries(
            width = 1268,
            height = 2756,
            rotation = 0,
            entries = listOf(
                WindowDumpEntry(popupMeta.copy(filtered = true), root = null),
                WindowDumpEntry(mainMeta.copy(filtered = true), root = null),
            ),
            forceWindowHeaders = true,
        )
        assertTrue(allFilteredDump.contains("[window id=w205 type=app layer=22 bounds=[120,900][1148,1600] focused filtered]"))
        assertTrue(allFilteredDump.contains("[window id=w101 type=app layer=1 bounds=[0,0][1268,2756] filtered]"))
        assertFalse(allFilteredDump.contains("退出房间"))
        assertFalse(allFilteredDump.contains("主页面"))
    }
}
