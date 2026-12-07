package dev.tea.androidhelper.helper

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ClickOcclusionGuardTest {
    private val helperPkg = "dev.tea.androidhelper"
    private val screenW = 1080
    private val screenH = 2400

    @Test
    fun `blocks click covered by active soft keyboard`() {
        val windows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(id = 2, layer = 30, bounds = BoundsBox(0, 1500, 1080, 2400), isInputMethod = true, packageName = "com.ime"),
        )
        val occluded = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 2150, 640, 2250),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = windows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(occluded is TargetTapResolution.Occluded)
        val finding = (occluded as TargetTapResolution.Occluded).finding
        assertTrue(finding.isKeyboard)
        assertEquals("soft keyboard", finding.occluderLabel)

        // Button above the keyboard is NOT blocked.
        val above = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 750, 640, 850),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = windows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(above is TargetTapResolution.TapPoint)
    }

    @Test
    fun `blocks click covered by higher layer dialog or floating window`() {
        val windows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(
                id = 2,
                layer = 25,
                bounds = BoundsBox(100, 700, 980, 1700),
                isFocusedOrActive = true,
                title = "权限申请",
                packageName = "com.android.permissioncontroller",
            ),
        )
        val occluded = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 1150, 640, 1250),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = windows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(occluded is TargetTapResolution.Occluded)
        val finding = (occluded as TargetTapResolution.Occluded).finding
        assertFalse(finding.isKeyboard)
        assertEquals("权限申请 (com.android.permissioncontroller)", finding.occluderLabel)
    }

    @Test
    fun `ignores helper overlays, accessibility overlays, same window and unfocused fullscreen overlays`() {
        val windows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(id = 5, layer = 50, bounds = BoundsBox(0, 0, 1080, 2400), isAccessibilityOverlay = true, packageName = "com.other.a11y"),
            WindowSnapshot(id = 6, layer = 55, bounds = BoundsBox(0, 0, 1080, 2400), packageName = helperPkg),
            WindowSnapshot(id = 7, layer = 60, bounds = BoundsBox(0, 0, 1080, 2400), isFocusedOrActive = false, packageName = "com.oem.watermark"),
        )
        for ((x, y) in listOf(500 to 60, 500 to 2340, 20 to 1200, 540 to 1200)) {
            val res = ClickOcclusionGuard.resolveTapTarget(
                targetBounds = BoundsBox(x - 10, y - 10, x + 10, y + 10),
                targetWindowId = 1,
                targetWindowLayer = 10,
                targetIsInputMethod = false,
                windows = windows,
                helperPackage = helperPkg,
                screenWidth = screenW,
                screenHeight = screenH,
            )
            assertTrue("unexpected occlusion at ($x,$y): $res", res is TargetTapResolution.TapPoint)
        }
    }

    @Test
    fun `ignores unfocused system windows and taps normal center without shifting`() {
        val w = 1268
        val h = 2756
        val windows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1268, 156), isSystemWindow = true, isFocusedOrActive = false, title = "StatusBar", packageName = "com.android.systemui"),
            WindowSnapshot(id = 2, layer = 11, bounds = BoundsBox(0, 2676, 1268, 2756), isSystemWindow = true, isFocusedOrActive = false, title = "NavigationBar", packageName = "com.android.systemui"),
            WindowSnapshot(id = 3, layer = 12, bounds = BoundsBox(0, 0, 60, 2756), isSystemWindow = true, isFocusedOrActive = false, title = "EdgeGesture", packageName = "com.android.systemui"),
            WindowSnapshot(id = 10, layer = 1, bounds = BoundsBox(0, 0, 1268, 2756), packageName = "com.demo"),
        )

        val targets = listOf(
            BoundsBox(476, 2609, 791, 2755) to (633.5f to 2682f),
            BoundsBox(400, 2680, 800, 2755) to (600f to 2717.5f),
            BoundsBox(100, 40, 300, 180) to (200f to 110f),
            BoundsBox(0, 160, 96, 260) to (48f to 210f),
        )
        for ((bounds, expectedCenter) in targets) {
            val res = ClickOcclusionGuard.resolveTapTarget(
                targetBounds = bounds,
                targetWindowId = 10,
                targetWindowLayer = 1,
                targetIsInputMethod = false,
                windows = windows,
                helperPackage = helperPkg,
                screenWidth = w,
                screenHeight = h,
            )
            assertTrue("expected TapPoint for $bounds, got $res", res is TargetTapResolution.TapPoint)
            val pt = res as TargetTapResolution.TapPoint
            assertEquals(expectedCenter.first, pt.x, 0.01f)
            assertEquals(expectedCenter.second, pt.y, 0.01f)
        }
    }

    @Test
    fun `blocks click covered by higher layer focused or active system window`() {
        val shadeWindows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(
                id = 2,
                layer = 30,
                bounds = BoundsBox(0, 0, 1080, 2400),
                isSystemWindow = true,
                isFocusedOrActive = true,
                title = "NotificationShade",
                packageName = "com.android.systemui",
            ),
        )
        val shadeRes = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 1150, 640, 1250),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = shadeWindows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(shadeRes is TargetTapResolution.Occluded)
        val shadeFinding = (shadeRes as TargetTapResolution.Occluded).finding
        assertFalse(shadeFinding.isKeyboard)
        assertEquals("NotificationShade (com.android.systemui)", shadeFinding.occluderLabel)

        val dialogWindows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(
                id = 3,
                layer = 25,
                bounds = BoundsBox(100, 800, 980, 1600),
                isSystemWindow = true,
                isFocusedOrActive = true,
                title = "SystemDialog",
                packageName = "android",
            ),
        )
        val dialogOccluded = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 1150, 640, 1250),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = dialogWindows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(dialogOccluded is TargetTapResolution.Occluded)
        val dialogFinding = (dialogOccluded as TargetTapResolution.Occluded).finding
        assertFalse(dialogFinding.isKeyboard)
        assertEquals("SystemDialog (android)", dialogFinding.occluderLabel)

        // Target outside the focused system dialog remains tappable at its normal center.
        val outsideRes = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 300, 640, 400),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = dialogWindows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(outsideRes is TargetTapResolution.TapPoint)
        val outsidePt = outsideRes as TargetTapResolution.TapPoint
        assertEquals(540f, outsidePt.x, 0.01f)
        assertEquals(350f, outsidePt.y, 0.01f)
    }
}
