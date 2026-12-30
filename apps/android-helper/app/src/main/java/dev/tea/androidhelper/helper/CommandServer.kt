package dev.tea.androidhelper.helper

import android.util.Log
import dev.tea.androidhelper.helper.protocol.AppsResponse
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.ErrorInfo
import dev.tea.androidhelper.helper.protocol.ErrorResponse
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperJson
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.PingResponse
import dev.tea.androidhelper.helper.protocol.ResolveTargetResponse
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.StateResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import java.net.BindException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement

/** Single dispatch entry for the helper command set. */
fun interface CommandExecutor {
    suspend fun execute(command: HelperCommand): CommandResult
}

/** Loopback-only server (Ktor + CIO), bound to 127.0.0.1; requires the pushed token. */
class CommandServer(
    private val port: Int,
    private val executor: CommandExecutor,
    private val readDisplayGeometry: () -> DisplayGeometry? = { null },
    private val onHostActivity: () -> Unit = {},
) {
    private val lock = Any()
    private var started = false
    private var stopped = false
    private var starterThread: Thread? = null
    private var engine: EmbeddedServer<*, *>? = null

    fun start() {
        val thread = synchronized(lock) {
            if (started || stopped) return
            started = true
            Thread({ runStartLoop() }, "tea-command-server-start-$port").also {
                starterThread = it
            }
        }
        thread.start()
    }

    private fun runStartLoop() {
        // A reinstall can leave the previous process holding the port briefly; retry off main thread.
        try {
            for (attempt in 1..15) {
                if (synchronized(lock) { stopped }) return
                var server: EmbeddedServer<*, *>? = null
                try {
                    server = embeddedServer(CIO, host = "127.0.0.1", port = port) {
                        helperApi(executor, readDisplayGeometry, onHostActivity)
                    }
                    server.start(wait = false)
                    val shouldStop = synchronized(lock) {
                        if (stopped) true else {
                            engine = server
                            false
                        }
                    }
                    if (shouldStop) {
                        stopEngineQuietly(server)
                    } else {
                        Log.i(HelperAccessibilityService.TAG, "command server listening on 127.0.0.1:$port")
                    }
                    return
                } catch (t: Throwable) {
                    stopEngineQuietly(server)
                    if (generateSequence(t) { it.cause }.any { it is BindException } && attempt < 15) {
                        Log.w(HelperAccessibilityService.TAG, "port $port busy (attempt $attempt); waiting")
                        if (synchronized(lock) { stopped }) return
                        try {
                            Thread.sleep(400)
                        } catch (_: InterruptedException) {
                            return
                        }
                        continue
                    }
                    Log.e(HelperAccessibilityService.TAG, "command server failed to start on port $port", t)
                    return
                }
            }
        } finally {
            synchronized(lock) {
                if (starterThread === Thread.currentThread()) starterThread = null
            }
        }
    }

    private fun stopEngineQuietly(
        server: EmbeddedServer<*, *>?,
        gracePeriodMillis: Long = 500,
        timeoutMillis: Long = 1000,
    ) {
        runCatching { server?.stop(gracePeriodMillis, timeoutMillis) }
    }

    fun stop(gracePeriodMillis: Long = 500, timeoutMillis: Long = 1000) {
        val threadToStop: Thread?
        val engineToStop: EmbeddedServer<*, *>?
        synchronized(lock) {
            stopped = true
            threadToStop = starterThread
            engineToStop = engine
            engine = null
        }
        threadToStop?.interrupt()
        stopEngineQuietly(engineToStop, gracePeriodMillis, timeoutMillis)
        if (threadToStop != null && threadToStop !== Thread.currentThread()) {
            try {
                threadToStop.join(2_000)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }
}

/**
 * Helper HTTP module (plugins + routing), kept as an [Application] extension for `testApplication`.
 *
 *   GET  /ping                     -> health + clock + live display geometry (no auth)
 *   GET  /tree[?system=1][&invisible=1][&windows=<id1,id2,...>] -> compact accessibility hierarchy text
 *   GET  /screenshot[?quality=]    -> original-size JPEG (full display)
 *   GET  /apps                     -> all visible installed applications with labels
 *   GET  /state                    -> helper clock, keyboard visibility, and drained transient events
 *   POST /landing                  -> session-end cleanup
 *   POST /action_boundary          -> mark host-dispatched action boundary for wait_transient
 *   POST /click_element            -> live ref lookup + tap or timed press
 *   POST /click_screen             -> explicit screen-coordinate tap or long-press
 *   POST /resolve_target           -> resolve ref to live clipped pixel bounds
 *   POST /swipe                    -> two-point swipe (hold_end=false) or zero-inertia scroll (hold_end=true) in pixels
 *   POST /text                     -> set or append text on the referenced focused editable field
 *   POST /clipboard                -> stage plain text onto the device clipboard
 *   POST /wait_transient           -> event-driven wait for toast/notification
 *   POST /key                      -> home|back|recents|notifications (optional count)
 */
fun Application.helperApi(
    executor: CommandExecutor,
    readDisplayGeometry: () -> DisplayGeometry? = { null },
    onHostActivity: () -> Unit = {},
    nowEpochMs: () -> Long = System::currentTimeMillis,
) {
    install(ContentNegotiation) {
        json(HelperJson)
    }
    install(StatusPages) {
        exception<HelperCommandException> { call, cause ->
            val status = when (cause.code) {
                ErrorCode.BAD_REQUEST, ErrorCode.INVALID_ARGUMENT -> HttpStatusCode.BadRequest
                ErrorCode.STALE_ELEMENT -> HttpStatusCode.Conflict
                ErrorCode.SCREENSHOT_FAILED, ErrorCode.DISPLAY_METRICS_UNAVAILABLE -> HttpStatusCode.InternalServerError
                ErrorCode.SCREENSHOT_UNSUPPORTED -> HttpStatusCode.NotImplemented
                ErrorCode.NO_TOKEN_SET, ErrorCode.UNAUTHORIZED -> HttpStatusCode.Unauthorized
                else -> HttpStatusCode.OK
            }
            call.respond(status, ErrorResponse(error = ErrorInfo(cause.code, cause.message)))
        }
        exception<BadRequestException> { call, cause ->
            val detail = cause.message ?: cause.cause?.message
            call.respond(
                HttpStatusCode.BadRequest,
                ErrorResponse(error = ErrorInfo(ErrorCode.BAD_REQUEST, detail ?: "malformed json body")),
            )
        }
        exception<Throwable> { call, cause ->
            Log.e(HelperAccessibilityService.TAG, "unhandled command failure", cause)
            call.respond(
                HttpStatusCode.InternalServerError,
                ErrorResponse(error = ErrorInfo(ErrorCode.INTERNAL, cause.message ?: "internal error")),
            )
        }
    }
    routing {
        get("/ping") {
            onHostActivity()
            val geometry = runCatching { readDisplayGeometry() }
                .getOrNull()
                ?.takeIf { it.width > 0 && it.height > 0 }
            call.respond(
                PingResponse(
                    tokenSet = TokenStore.isSet,
                    nowEpochMs = nowEpochMs(),
                    width = geometry?.width,
                    height = geometry?.height,
                    rotation = geometry?.rotation,
                ),
            )
        }

        get("/tree") {
            call.authed(onHostActivity) {
                val system = call.request.queryParameters["system"]
                    ?.let { it == "1" || it.equals("true", true) } ?: false
                val includeInvisible = call.request.queryParameters["invisible"]
                    ?.let { it == "1" || it.equals("true", true) } ?: false
                val windowFilter = parseWindowFilterQuery(
                    call.request.queryParameters.getAll("windows")?.joinToString(","),
                )
                call.respondResult(
                    executor.execute(
                        HelperCommand.DumpTree(
                            includeSystem = system,
                            includeInvisible = includeInvisible,
                            windowFilter = windowFilter,
                        ),
                    ),
                )
            }
        }

        get("/screenshot") {
            call.authed(onHostActivity) {
                val quality = (call.request.queryParameters["quality"]?.toIntOrNull() ?: 82).coerceIn(1, 100)
                call.respondResult(executor.execute(HelperCommand.Screenshot(quality = quality)))
            }
        }

        get("/apps") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(HelperCommand.ListApps)) }
        }

        get("/state") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(HelperCommand.PollState)) }
        }

        post("/landing") {
            call.authed(onActivity = null) {
                call.response.header(HttpHeaders.Connection, "close")
                call.respondResult(executor.execute(HelperCommand.Landing))
            }
        }

        post("/action_boundary") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(HelperCommand.MarkActionBoundary)) }
        }

        post("/click_element") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receiveClickElementCommand())) }
        }

        post("/click_screen") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receiveClickScreenCommand())) }
        }

        post("/resolve_target") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receiveRefCommand<HelperCommand.ResolveTarget>())) }
        }

        post("/swipe") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.Swipe>())) }
        }

        post("/text") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receiveSetTextCommand())) }
        }

        post("/key") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.KeyPress>())) }
        }

        post("/clipboard") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.SetClipboard>())) }
        }

        post("/wait_transient") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.WaitTransient>())) }
        }
    }
}

internal fun parseWindowFilterQuery(raw: String?): Set<String>? {
    if (raw.isNullOrBlank()) return null
    val ids = raw.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toSet()
    return ids.ifEmpty { null }
}

private val STRICT_INT_DURATION_REGEX = Regex("^-?\\d+$")

internal fun validateClickDurationField(body: JsonObject) {
    if ("duration_ms" !in body) return
    val primitive = body["duration_ms"] as? JsonPrimitive
    val parsed = if (
        primitive != null &&
        !primitive.isString &&
        STRICT_INT_DURATION_REGEX.matches(primitive.content)
    ) {
        primitive.content.toLongOrNull()
    } else {
        null
    }
    if (
        parsed == null ||
        parsed !in AccessibilityActions.MIN_CLICK_DURATION_MS..AccessibilityActions.MAX_CLICK_DURATION_MS
    ) {
        throw HelperCommandException(
            ErrorCode.INVALID_ARGUMENT,
            "duration_ms must be an integer between ${AccessibilityActions.MIN_CLICK_DURATION_MS} and ${AccessibilityActions.MAX_CLICK_DURATION_MS}.",
        )
    }
}

// HelperJson ignores extra keys. Do not silently act on a ref with conflicting target fields.
private suspend fun ApplicationCall.receiveRefJsonObject(): JsonObject {
    val body = receive<JsonObject>()
    if ("selector" in body || "include_system_ui" in body) {
        throw HelperCommandException(ErrorCode.INVALID_ARGUMENT, "Element actions accept only a ref as the target.")
    }
    return body
}

private inline fun <reified T : HelperCommand> decodeRefCommand(body: JsonObject): T =
    try {
        HelperJson.decodeFromJsonElement<T>(body)
    } catch (e: SerializationException) {
        throw BadRequestException("Invalid element action body", e)
    }

private suspend fun ApplicationCall.receiveClickElementCommand(): HelperCommand.ClickElement {
    val body = receiveRefJsonObject()
    validateClickDurationField(body)
    return decodeRefCommand(body)
}

private suspend fun ApplicationCall.receiveClickScreenCommand(): HelperCommand.ClickScreen {
    val body = receive<JsonObject>()
    validateClickDurationField(body)
    return try {
        HelperJson.decodeFromJsonElement<HelperCommand.ClickScreen>(body)
    } catch (e: SerializationException) {
        throw BadRequestException("Invalid click_screen body", e)
    }
}

private suspend inline fun <reified T : HelperCommand> ApplicationCall.receiveRefCommand(): T =
    decodeRefCommand(receiveRefJsonObject())

private suspend fun ApplicationCall.receiveSetTextCommand(): HelperCommand.SetText {
    val body = receiveRefJsonObject()
    val refEl = body["ref"]
    if (refEl == null || refEl is JsonNull) {
        throw HelperCommandException(
            ErrorCode.INVALID_ARGUMENT,
            "ref is required for POST /text.",
        )
    }
    return decodeRefCommand(body)
}

private suspend fun ApplicationCall.authed(
    onActivity: (() -> Unit)?,
    block: suspend () -> Unit,
) {
    val expected = TokenStore.token
    if (expected.isNullOrBlank()) {
        throw HelperCommandException(
            ErrorCode.NO_TOKEN_SET,
            "push a token first: adb shell am broadcast -n <pkg>/.helper.TokenReceiver " +
                "-a dev.tea.androidhelper.SET_TOKEN --es token <hex>",
        )
    }
    val supplied = request.headers["X-Tea-Token"]
    if (supplied != expected) {
        throw HelperCommandException(ErrorCode.UNAUTHORIZED, "token mismatch (caller stale or cleared)")
    }
    onActivity?.invoke()
    block()
}

private suspend fun ApplicationCall.respondResult(result: CommandResult) {
    when (result) {
        is SimpleResponse -> respond(result)
        is AppsResponse -> respond(result)
        is StateResponse -> respond(result)
        is TransientWaitResponse -> respond(result)
        is ResolveTargetResponse -> respond(result)
        is TreeText -> respondText(result.text, ContentType.Text.Plain)
        is ImageBytes -> {
            response.header("X-Tea-Width", result.width.toString())
            response.header("X-Tea-Height", result.height.toString())
            response.header("X-Tea-Format", result.format)
            respondBytes(result.bytes, ContentType.Image.JPEG)
        }
    }
}
