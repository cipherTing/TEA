package dev.tea.androidhelper

import org.junit.Assert.assertEquals
import org.junit.Test

class MainActivityTest {
    @Test
    fun formatsVersionLabelWithAndWithoutVersion() {
        assertEquals("TEA Helper · v0.1.2", MainActivity.formatVersionLabel("TEA Helper", "0.1.2"))
        assertEquals("TEA 助手 · v1.0", MainActivity.formatVersionLabel("TEA 助手", " 1.0 "))
        assertEquals("TEA Helper", MainActivity.formatVersionLabel("TEA Helper", "   "))
    }

    @Test
    fun exposesOfficialGitHubRepoUrl() {
        assertEquals("https://github.com/cipherTing/TEA", MainActivity.GITHUB_URL)
    }

    @Test
    fun resolvesAllFourInsetSidesMergingSystemBarsAndDisplayCutout() {
        assertEquals(
            MainActivity.InsetPadding(left = 48, top = 84, right = 64, bottom = 36),
            MainActivity.resolveInsetPadding(
                sysLeft = 0,
                sysTop = 84,
                sysRight = 64,
                sysBottom = 36,
                cutoutLeft = 48,
                cutoutTop = 60,
                cutoutRight = 0,
                cutoutBottom = 0,
            ),
        )
        assertEquals(
            MainActivity.InsetPadding(left = 0, top = 0, right = 0, bottom = 0),
            MainActivity.resolveInsetPadding(
                sysLeft = -10,
                sysTop = -5,
                sysRight = 0,
                sysBottom = -1,
            ),
        )
    }
}
