package dev.tea.androidhelper.helper

/** In-memory session token pushed by the host (see TokenReceiver). Never persisted. */
object TokenStore {
    @Volatile
    var token: String? = null
        private set

    val isSet: Boolean get() = !token.isNullOrBlank()

    fun set(value: String?) {
        token = value?.trim()?.takeIf { it.isNotEmpty() }
    }
}
