package dev.tea.androidhelper.helper

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Receives the host's session token (ARTEMIS-style protected push).
 *
 * The receiver is guarded in the manifest by
 * `android.permission.WRITE_SECURE_SETTINGS`, a permission ordinary apps cannot hold
 * but the adb shell user does, so only something with adb access to the device can
 * set (or clear) the token:
 *
 * ```
 * adb shell am broadcast -n dev.tea.androidhelper/.helper.TokenReceiver \
 *     -a dev.tea.androidhelper.SET_TOKEN --es token <hex>
 * ```
 */
class TokenReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (ACTION_SET_TOKEN != intent.action) return
        val value = intent.getStringExtra(EXTRA_TOKEN)
        TokenStore.set(value)
        HelperAccessibilityService.instance?.onTokenChanged(TokenStore.isSet)
        Log.i(HelperAccessibilityService.TAG, if (TokenStore.isSet) "Session token set" else "Session token cleared")
    }

    companion object {
        const val ACTION_SET_TOKEN = "dev.tea.androidhelper.SET_TOKEN"
        const val EXTRA_TOKEN = "token"
    }
}
