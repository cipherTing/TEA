package dev.tea.androidhelper

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.widget.TextView
import android.widget.Toast

/**
 * Lightweight launcher entry for TEA Helper.
 *
 * Displays the TEA teacup identity, a short greeting, and a clickable link to the
 * project GitHub repository. All automation continues to run passively via
 * [dev.tea.androidhelper.helper.HelperAccessibilityService].
 */
class MainActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        configureSystemBars()

        val root = findViewById<View>(R.id.rootScroll)
        root.setOnApplyWindowInsetsListener { view, insets ->
            val pad = extractInsetPadding(insets)
            view.setPadding(pad.left, pad.top, pad.right, pad.bottom)
            insets
        }
        root.requestApplyInsets()

        findViewById<TextView>(R.id.githubButton).setOnClickListener {
            openGitHubRepo()
        }

        findViewById<TextView>(R.id.versionText).text = resolveVersionLabel()
    }

    private fun configureSystemBars() {
        val barColor = Color.parseColor("#100F0E")
        @Suppress("DEPRECATION")
        window.statusBarColor = barColor
        @Suppress("DEPRECATION")
        window.navigationBarColor = barColor
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.insetsController?.setSystemBarsAppearance(
                0,
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
            )
        }
    }

    private fun extractInsetPadding(insets: WindowInsets): InsetPadding {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val combined = insets.getInsets(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
            )
            return resolveInsetPadding(
                sysLeft = combined.left,
                sysTop = combined.top,
                sysRight = combined.right,
                sysBottom = combined.bottom,
            )
        }
        @Suppress("DEPRECATION")
        val sysLeft = insets.systemWindowInsetLeft
        @Suppress("DEPRECATION")
        val sysTop = insets.systemWindowInsetTop
        @Suppress("DEPRECATION")
        val sysRight = insets.systemWindowInsetRight
        @Suppress("DEPRECATION")
        val sysBottom = insets.systemWindowInsetBottom
        val cutout = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            insets.displayCutout
        } else {
            null
        }
        return resolveInsetPadding(
            sysLeft = sysLeft,
            sysTop = sysTop,
            sysRight = sysRight,
            sysBottom = sysBottom,
            cutoutLeft = cutout?.safeInsetLeft ?: 0,
            cutoutTop = cutout?.safeInsetTop ?: 0,
            cutoutRight = cutout?.safeInsetRight ?: 0,
            cutoutBottom = cutout?.safeInsetBottom ?: 0,
        )
    }

    private fun openGitHubRepo() {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(GITHUB_URL))
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.main_github_open_failed, Toast.LENGTH_SHORT).show()
        }
    }

    private fun resolveVersionLabel(): String {
        val versionName = runCatching {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.getPackageInfo(
                    packageName,
                    PackageManager.PackageInfoFlags.of(0L),
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.getPackageInfo(packageName, 0)
            }
            info.versionName?.trim().orEmpty()
        }.getOrDefault("")
        return formatVersionLabel(getString(R.string.app_name), versionName)
    }

    internal data class InsetPadding(
        val left: Int,
        val top: Int,
        val right: Int,
        val bottom: Int,
    )

    internal companion object {
        const val GITHUB_URL = "https://github.com/cipherTing/TEA"

        fun formatVersionLabel(appName: String, versionName: String): String {
            val trimmed = versionName.trim()
            return if (trimmed.isEmpty()) appName else "$appName · v$trimmed"
        }

        fun resolveInsetPadding(
            sysLeft: Int,
            sysTop: Int,
            sysRight: Int,
            sysBottom: Int,
            cutoutLeft: Int = 0,
            cutoutTop: Int = 0,
            cutoutRight: Int = 0,
            cutoutBottom: Int = 0,
        ): InsetPadding = InsetPadding(
            left = maxOf(0, sysLeft, cutoutLeft),
            top = maxOf(0, sysTop, cutoutTop),
            right = maxOf(0, sysRight, cutoutRight),
            bottom = maxOf(0, sysBottom, cutoutBottom),
        )
    }
}
