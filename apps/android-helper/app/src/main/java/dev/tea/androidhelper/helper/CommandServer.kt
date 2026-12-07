package dev.tea.androidhelper.helper

import android.util.Log
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.AppsResponse
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.ErrorInfo
import dev.tea.androidhelper.helper.protocol.ErrorResponse
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperJson
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.PingResponse
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.StateResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import io.ktor.http.ContentType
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

/** Loopback-only server (Ktor + CIO), bound to 127.0.0.1; requires the pushed token. */
class CommandServer(
    private val port: Int,
    private val executor: CommandExecutor,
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
        // A reinstall can leave the previous process holding the port for a moment. Waiting for
        // it (off the main thread) is much kinder than crashing the whole app on BindException.
        try {
            for (attempt in 1..15) {
                if (synchronized(lock) { stopped }) return
                var server: EmbeddedServer<*, *>? = null
                try {
                    server = embeddedServer(CIO, host = "127.0.0.1", port = port) {
                        helperApi(executor)
                    }
                    server.start(wait = false)
                    val shouldStop = synchronized(lock) {
                        if (stopped) {
                            true
                        } else {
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
                    if (isBindException(t)) {
                        if (attempt < 15) {
                            Log.w(HelperAccessibilityService.TAG, "port $port busy (attempt $attempt); waiting")
                            if (synchronized(lock) { stopped }) return
                            try {
                                Thread.sleep(400)
                            } catch (_: InterruptedException) {
                                return
                            }
                            continue
                        }
                        Log.e(HelperAccessibilityService.TAG, "command server could not bind port $port", t)
                        return
                    }
                    Log.e(HelperAccessibilityService.TAG, "command server failed to start", t)
                    return
                }
            }
            Log.e(HelperAccessibilityService.TAG, "command server could not bind port $port")
        } finally {
            synchronized(lock) {
                if (starterThread === Thread.currentThread()) {
                    starterThread = null
                }
            }
        }
    }

    private fun isBindException(t: Throwable): Boolean =
        generateSequence(t) { it.cause }.any { it is BindException }

    private fun stopEngineQuietly(server: EmbeddedServer<*, *>?) {
        try {
            server?.stop(500, 1000)
        } catch (_: Throwable) {
        }
    }

    fun stop() {
        val threadToStop: Thread?
        val engineToStop: EmbeddedServer<*, *>?
        synchronized(lock) {
            stopped = true
            threadToStop = starterThread
            engineToStop = engine
            engine = null
        }
        threadToStop?.interrupt()
        stopEngineQuietly(engineToStop)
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
 * The helper HTTP application module: plugins + routing, nothing else.
 * Kept as a plain [Application] extension so tests can mount it via `testApplication`.
 *
 * Routes are a thin layer: receive -> command -> [CommandExecutor] -> respond.
 *
 *   GET  /ping                     -> health (no auth)
 *   GET  /tree[?system=1]          -> compact accessibility hierarchy text
 *   GET  /screenshot[?window=0|1][&quality=] -> original-size JPEG (full display by default)
 *   GET  /apps -> all visible installed applications with labels, without filtering or truncation
 *   GET  /state -> helper clock, keyboard visibility, and drained transient events
 *   POST /landing                  -> session-end cleanup
 *   POST /click_element           -> fresh selector lookup + tap
 *   POST /click_screen            -> explicit screen-coordinate tap or long-press
 *   POST /long_press_element      -> fresh selector lookup + long-press
 *   POST /find_elements           -> compact tree snippets for selector matches
 *   POST /swipe  {x1,y1,x2,y2,duration?} -> two-point swipe in pixels
 *   POST /text   {text,append?,target?} -> optionally resolve/focus a target, then set text via accessibility
 *   POST /clipboard {text}         -> stage plain text onto the device clipboard
 *   POST /wait_transient {text,match_mode?,timeout_ms?} -> event-driven wait for toast/notification
 *   POST /key    {key}             -> home|back|recents|notifications
 *   POST /double_tap {x,y} /drag {x1,y1,x2,y2,duration?} /pinch {scale,x?,y?,duration?}
 */
fun Application.helperApi(executor: CommandExecutor) {
    install(ContentNegotiation) {
        json(HelperJson)
    }
    install(StatusPages) {
        exception<HelperCommandException> { call, cause ->
            val status = when (cause.code) {
                ErrorCode.SCREENSHOT_FAILED -> HttpStatusCode.InternalServerError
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
            call.respond(PingResponse(tokenSet = TokenStore.isSet))
        }

        get("/tree") {
            call.authed {
                val q = call.request.queryParameters
                val system = q["system"]?.let { it == "1" || it.equals("true", true) } ?: false
                call.respondResult(executor.execute(HelperCommand.DumpTree(includeSystem = system)))
            }
        }

        get("/screenshot") {
            call.authed {
                val q = call.request.queryParameters
                val windowOnly = q["window"]?.let { it == "1" || it.equals("true", true) } ?: false
                val quality = (q["quality"]?.toIntOrNull() ?: 82).coerceIn(1, 100)
                call.respondResult(
                    executor.execute(
                        HelperCommand.Screenshot(
                            windowOnly = windowOnly,
                            quality = quality,
                        ),
                    ),
                )
            }
        }

        get("/apps") {
            call.authed {
                call.respondResult(executor.execute(HelperCommand.ListApps))
            }
        }

        get("/state") {
            call.authed {
                call.respondResult(executor.execute(HelperCommand.PollState))
            }
        }

        post("/landing") {
            call.authed {
                call.respondResult(executor.execute(HelperCommand.Landing))
            }
        }

        post("/click_element") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.ClickElement>()))
            }
        }

        post("/click_screen") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.ClickScreen>()))
            }
        }

        post("/long_press_element") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.LongPressElement>()))
            }
        }

        post("/find_elements") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.FindElements>()))
            }
        }

        post("/swipe") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.Swipe>()))
            }
        }

        post("/text") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.SetText>()))
            }
        }

        post("/key") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.KeyPress>()))
            }
        }

        post("/double_tap") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.DoubleTap>()))
            }
        }

        post("/drag") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.Drag>()))
            }
        }

        post("/pinch") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.Pinch>()))
            }
        }

        post("/clipboard") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.SetClipboard>()))
            }
        }

        post("/wait_transient") {
            call.authed {
                call.respondResult(executor.execute(call.receive<HelperCommand.WaitTransient>()))
            }
        }
    }
}

private suspend fun ApplicationCall.authed(block: suspend () -> Unit) {
    val expected = TokenStore.token
    if (expected.isNullOrBlank()) {
        throw HelperCommandException(
            ErrorCode.NO_TOKEN_SET,
            "push a token first: adb shell am broadcast -n <pkg>/.helper.TokenReceiver " +
                "-a dev.tea.androidhelper.SET_TOKEN --es token <hex>",
        )
    }
    val supplied = request.headers["X-Tea-Token"] ?: request.queryParameters["token"]
    if (supplied != expected) {
        throw HelperCommandException(ErrorCode.UNAUTHORIZED, "token mismatch (caller stale or cleared)")
    }
    block()
}

private suspend fun ApplicationCall.respondResult(result: CommandResult) {
    when (result) {
        is SimpleResponse -> respond(result)
        is AppsResponse -> respond(result)
        is StateResponse -> respond(result)
        is TransientWaitResponse -> respond(result)
        is TreeText -> respondText(result.text, ContentType.Text.Plain)
        is ImageBytes -> {
            response.header("X-Tea-Width", result.width.toString())
            response.header("X-Tea-Height", result.height.toString())
            response.header("X-Tea-Format", result.format)
            respondBytes(result.bytes, ContentType.Image.JPEG)
        }
    }
}
