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
    fun `allows click on higher-layer dialog or system overlay above soft keyboard while blocking lower-layer app`() {
        val windows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(id = 2, layer = 30, bounds = BoundsBox(0, 1400, 1080, 2400), isInputMethod = true, packageName = "com.ime"),
            WindowSnapshot(
                id = 3,
                layer = 40,
                bounds = BoundsBox(80, 1200, 1000, 1900),
                isSystemWindow = true,
                isFocusedOrActive = true,
                title = "PermissionDialog",
                packageName = "com.android.permissioncontroller",
            ),
            WindowSnapshot(
                id = 4,
                layer = 35,
                bounds = BoundsBox(100, 1500, 980, 1850),
                isFocusedOrActive = true,
                title = "AlertDialog",
                packageName = "com.demo",
            ),
        )

        // 1. High-layer system overlay (layer 40) above IME (layer 30) inside IME bounds is NOT occluded.
        val sysOverlayTarget = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(300, 1600, 780, 1720),
            targetWindowId = 3,
            targetWindowLayer = 40,
            targetIsInputMethod = false,
            windows = windows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue("Expected TapPoint for high-layer system dialog above IME, got $sysOverlayTarget", sysOverlayTarget is TargetTapResolution.TapPoint)
        val sysPt = sysOverlayTarget as TargetTapResolution.TapPoint
        assertEquals(540f, sysPt.x, 0.01f)
        assertEquals(1660f, sysPt.y, 0.01f)

        // 2. Higher-layer app dialog (layer 35) above IME (layer 30), outside system dialog id=3, is NOT occluded by IME.
        val appDialogOnlyWindows = windows.filterNot { it.id == 3 }
        val appDialogTarget = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(300, 1600, 780, 1720),
            targetWindowId = 4,
            targetWindowLayer = 35,
            targetIsInputMethod = false,
            windows = appDialogOnlyWindows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue("Expected TapPoint for app dialog above IME, got $appDialogTarget", appDialogTarget is TargetTapResolution.TapPoint)

        // 3. Low-layer app (layer 10) below IME (layer 30) IS still occluded by IME.
        val lowAppTarget = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(300, 2000, 780, 2120),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = windows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue("Expected Occluded for low-layer app under IME, got $lowAppTarget", lowAppTarget is TargetTapResolution.Occluded)
        val finding = (lowAppTarget as TargetTapResolution.Occluded).finding
        assertTrue(finding.isKeyboard)
        assertEquals("soft keyboard", finding.occluderLabel)

        // 4. Unknown target window layer does not falsely occlude against IME.
        val unknownLayerTarget = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(300, 2000, 780, 2120),
            targetWindowId = 1,
            targetWindowLayer = null,
            targetIsInputMethod = false,
            windows = windows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
        )
        assertTrue(unknownLayerTarget is TargetTapResolution.TapPoint)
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

    @Test
    fun `applies pixel offset relative to center, validates screen bounds even without windows, and checks occlusion at offset point`() {
        val targetBounds = BoundsBox(400, 2680, 600, 2740) // center (500, 2710)
        // Offset above element's own bounds (into icon area) succeeds even when windows list is empty.
        val shifted = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = targetBounds,
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1268,
            screenHeight = 2756,
            offsetX = 12f,
            offsetY = -70f,
        )
        assertTrue("Expected TapPoint, got $shifted", shifted is TargetTapResolution.TapPoint)
        val pt = shifted as TargetTapResolution.TapPoint
        assertEquals(512f, pt.x, 0.01f)
        assertEquals(2640f, pt.y, 0.01f)

        // Offset outside screen bounds -> InvalidPoint (never clamped), even with empty windows.
        val outBottom = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = targetBounds,
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1268,
            screenHeight = 2756,
            offsetX = 0f,
            offsetY = 500f,
        )
        assertTrue("Expected InvalidPoint, got $outBottom", outBottom is TargetTapResolution.InvalidPoint)
        assertTrue((outBottom as TargetTapResolution.InvalidPoint).reason.contains("outside 1268x2756"))

        val outNegative = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(10, 10, 50, 50),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1268,
            screenHeight = 2756,
            offsetX = -30.2f,
            offsetY = 0f,
        )
        assertTrue("Expected InvalidPoint for negative x, got $outNegative", outNegative is TargetTapResolution.InvalidPoint)
        assertTrue((outNegative as TargetTapResolution.InvalidPoint).reason.contains("(-1,"))

        // Fractional negative result (-0.1f from center x=20 + offset -20.1f) must NOT truncate to 0 and slip through.
        val outTinyNegative = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(0, 100, 40, 140), // center (20, 120)
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1080,
            screenHeight = 2400,
            offsetX = -20.1f,
            offsetY = 0f,
        )
        assertTrue("Expected InvalidPoint for -0.1f x, got $outTinyNegative", outTinyNegative is TargetTapResolution.InvalidPoint)
        assertTrue((outTinyNegative as TargetTapResolution.InvalidPoint).reason.contains("(-1,"))

        // Non-finite offset -> InvalidPoint.
        val nanOffset = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = targetBounds,
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1268,
            screenHeight = 2756,
            offsetX = Float.NaN,
            offsetY = 0f,
        )
        assertTrue(nanOffset is TargetTapResolution.InvalidPoint)

        // Occlusion is evaluated at the FINAL offset point:
        // center (540, 1450) is above keyboard (y >= 1500), but offset (0, +100) lands at (540, 1550) inside keyboard -> Occluded.
        val imeWindows = listOf(
            WindowSnapshot(id = 1, layer = 10, bounds = BoundsBox(0, 0, 1080, 2400), packageName = "com.demo"),
            WindowSnapshot(id = 2, layer = 30, bounds = BoundsBox(0, 1500, 1080, 2400), isInputMethod = true, packageName = "com.ime"),
        )
        val offsetIntoIme = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 1400, 640, 1500),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = imeWindows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
            offsetX = 0f,
            offsetY = 100f,
        )
        assertTrue("Expected Occluded when offset lands inside IME, got $offsetIntoIme", offsetIntoIme is TargetTapResolution.Occluded)
        assertTrue((offsetIntoIme as TargetTapResolution.Occluded).finding.isKeyboard)

        // Conversely, center (540, 1550) is inside keyboard, offset (0, -100) moves to (540, 1450) above keyboard -> TapPoint.
        val offsetClearOfIme = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(440, 1500, 640, 1600),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = imeWindows,
            helperPackage = helperPkg,
            screenWidth = screenW,
            screenHeight = screenH,
            offsetX = 0f,
            offsetY = -100f,
        )
        assertTrue("Expected TapPoint when offset clears IME, got $offsetClearOfIme", offsetClearOfIme is TargetTapResolution.TapPoint)
        assertEquals(1450f, (offsetClearOfIme as TargetTapResolution.TapPoint).y, 0.01f)

        // Exact upper bound (tapX == screenWidth / tapY == screenHeight) is rejected as out-of-bounds.
        val atRightEdge = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(1000, 500, 1080, 600),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1080,
            screenHeight = 2400,
            offsetX = 40f,
            offsetY = 0f,
        )
        assertTrue("Expected InvalidPoint when tapX == screenWidth", atRightEdge is TargetTapResolution.InvalidPoint)

        val atBottomEdge = ClickOcclusionGuard.resolveTapTarget(
            targetBounds = BoundsBox(400, 2300, 600, 2400),
            targetWindowId = 1,
            targetWindowLayer = 10,
            targetIsInputMethod = false,
            windows = emptyList(),
            helperPackage = helperPkg,
            screenWidth = 1080,
            screenHeight = 2400,
            offsetX = 0f,
            offsetY = 50f,
        )
        assertTrue("Expected InvalidPoint when tapY == screenHeight", atBottomEdge is TargetTapResolution.InvalidPoint)

        // Non-finite offsetY / +Infinity are rejected as InvalidPoint, while non-positive screen dimensions
        // with non-zero offset return DisplayMetricsUnavailable (never misreported as invalid_argument).
        data class InvalidCase(val ox: Float, val oy: Float, val sw: Int, val sh: Int)
        for ((ox, oy, sw, sh) in listOf(
            InvalidCase(Float.POSITIVE_INFINITY, 0f, 1080, 2400),
            InvalidCase(0f, Float.NaN, 1080, 2400),
        )) {
            val res = ClickOcclusionGuard.resolveTapTarget(
                targetBounds = BoundsBox(100, 100, 200, 200),
                targetWindowId = 1,
                targetWindowLayer = 10,
                targetIsInputMethod = false,
                windows = emptyList(),
                helperPackage = helperPkg,
                screenWidth = sw,
                screenHeight = sh,
                offsetX = ox,
                offsetY = oy,
            )
            assertTrue("Expected InvalidPoint for ($ox, $oy, $sw, $sh), got $res", res is TargetTapResolution.InvalidPoint)
        }
        for ((ox, oy, sw, sh) in listOf(
            InvalidCase(10f, 0f, 0, 2400),
            InvalidCase(0f, -10f, 1080, 0),
            InvalidCase(10f, -10f, 0, 0),
        )) {
            val res = ClickOcclusionGuard.resolveTapTarget(
                targetBounds = BoundsBox(100, 100, 200, 200),
                targetWindowId = 1,
                targetWindowLayer = 10,
                targetIsInputMethod = false,
                windows = emptyList(),
                helperPackage = helperPkg,
                screenWidth = sw,
                screenHeight = sh,
                offsetX = ox,
                offsetY = oy,
            )
            assertTrue(
                "Expected DisplayMetricsUnavailable for ($ox, $oy, $sw, $sh), got $res",
                res is TargetTapResolution.DisplayMetricsUnavailable,
            )
        }
    }
}
