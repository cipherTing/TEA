package dev.tea.androidhelper.helper

import android.os.Build
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.StateResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsBytes
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.server.testing.testApplication
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

/** Wire-level checks for the helper HTTP surface, mounted via Ktor `testApplication`. */
class HelperApiTest {

    @Before
    fun resetToken() {
        TokenStore.set(null)
    }

    private class FakeExecutor(
        private val respond: (HelperCommand) -> CommandResult,
    ) : CommandExecutor {
        val seen = mutableListOf<HelperCommand>()

        override suspend fun execute(command: HelperCommand): CommandResult {
            seen += command
            return respond(command)
        }
    }

    private val okExecutor = FakeExecutor { command ->
        when (command) {
            is HelperCommand.ClickScreen -> SimpleResponse(detail = "clicked ${command.description} at ${command.x.toInt()},${command.y.toInt()}")
            is HelperCommand.DumpTree -> TreeText("[1080x2400 rotation=0]\n- View [0,0][1080,2400]")
            is HelperCommand.Screenshot -> ImageBytes(byteArrayOf(1, 2, 3), width = 100, height = 200)
            is HelperCommand.PollState -> StateResponse(
                nowEpochMs = 1_700_000_000_123L,
                keyboardVisible = true,
                events = listOf(
                    HelperEventDto(
                        kind = "toast",
                        epochMs = 1_700_000_000_050L,
                        pkg = "com.demo",
                        text = "Saved",
                    ),
                    HelperEventDto(
                        kind = "notification",
                        epochMs = 1_700_000_000_080L,
                        pkg = "com.demo",
                        text = "Copied",
                    ),
                ),
            )
            else -> SimpleResponse(detail = "ok")
        }
    }

    @Test
    fun `ping is open and reports token state`() = testApplication {
        application { helperApi(okExecutor) }
        val response = client.get("/ping")
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `click_screen round trip keeps wire shape and forwards command`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x":540.5,"y":719.25,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"ok":true,"detail":"clicked Save at 540,719"}""", response.bodyAsText())
        assertEquals(HelperCommand.ClickScreen(540.5f, 719.25f, null, "Save"), okExecutor.seen.single())
    }

    @Test
    fun `state endpoint returns helper clock, keyboard flag and events`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.get("/state") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":true,"now_epoch_ms":1700000000123,"keyboard_visible":true,"events":[{"kind":"toast","epoch_ms":1700000000050,"pkg":"com.demo","text":"Saved"},{"kind":"notification","epoch_ms":1700000000080,"pkg":"com.demo","text":"Copied"}]}""",
            response.bodyAsText(),
        )
        assertEquals(HelperCommand.PollState, okExecutor.seen.single())
    }

    @Test
    fun `missing token is rejected`() = testApplication {
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            contentType(ContentType.Application.Json)
            setBody("""{"x":1,"y":2,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.Unauthorized, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"no_token_set","message":"push a token first: adb shell am broadcast -n <pkg>/.helper.TokenReceiver -a dev.tea.androidhelper.SET_TOKEN --es token <hex>"}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `wrong token is rejected`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "nope")
            contentType(ContentType.Application.Json)
            setBody("""{"x":1,"y":2,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.Unauthorized, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"unauthorized","message":"token mismatch (caller stale or cleared)"}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `malformed json is a 400`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("not json")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
    }

    @Test
    fun `missing field is a 400`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"y":719}""")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
    }

    @Test
    fun `business error keeps the legacy 200 shape`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(ErrorCode.NO_FOCUS, "No focused text field. Tap the field first.")
        }
        application { helperApi(executor) }
        val response = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"hi"}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"no_focus","message":"No focused text field. Tap the field first."}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `screenshot failure keeps the legacy 500 shape`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { throw HelperCommandException(ErrorCode.SCREENSHOT_FAILED) }
        application { helperApi(executor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.InternalServerError, response.status)
        assertEquals("""{"ok":false,"error":{"code":"screenshot_failed"}}""", response.bodyAsText())
    }

    @Test
    fun `screenshot unsupported returns HTTP 501`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(
                ErrorCode.SCREENSHOT_UNSUPPORTED,
                "Accessibility screenshot requires Android 11 (API 30)+.",
            )
        }
        application { helperApi(executor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.NotImplemented, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"screenshot_unsupported","message":"Accessibility screenshot requires Android 11 (API 30)+."}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `clipboard route forwards SetClipboard and surfaces clipboard_failed`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val okRes = client.post("/clipboard") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"你好世界"}""")
        }
        assertEquals(HttpStatusCode.OK, okRes.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", okRes.bodyAsText())
        assertEquals(HelperCommand.SetClipboard("你好世界"), okExecutor.seen.single())
    }

    @Test
    fun `single-route text errors surface cleanly`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            when (command) {
                is HelperCommand.SetText -> throw HelperCommandException(
                    ErrorCode.SET_TEXT_REJECTED,
                    "The focused field rejected ACTION_SET_TEXT; use paste instead.",
                )
                is HelperCommand.SetClipboard -> throw HelperCommandException(
                    ErrorCode.CLIPBOARD_FAILED,
                    "Could not write text to the device clipboard.",
                )
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(executor) }

        val textRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"abc"}""")
        }
        assertEquals(HttpStatusCode.OK, textRes.status)
        assertEquals(
            """{"ok":false,"error":{"code":"set_text_rejected","message":"The focused field rejected ACTION_SET_TEXT; use paste instead."}}""",
            textRes.bodyAsText(),
        )

        val clipRes = client.post("/clipboard") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"abc"}""")
        }
        assertEquals(HttpStatusCode.OK, clipRes.status)
        assertEquals(
            """{"ok":false,"error":{"code":"clipboard_failed","message":"Could not write text to the device clipboard."}}""",
            clipRes.bodyAsText(),
        )
    }

    @Test
    fun `tree is passed through as plain text and forwards system query flag`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }

        val defaultRes = client.get("/tree") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, defaultRes.status)
        assertEquals("[1080x2400 rotation=0]\n- View [0,0][1080,2400]", defaultRes.bodyAsText())

        val oneRes = client.get("/tree?system=1") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, oneRes.status)

        val trueRes = client.get("/tree?system=true") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, trueRes.status)

        assertEquals(
            listOf(
                HelperCommand.DumpTree(includeSystem = false),
                HelperCommand.DumpTree(includeSystem = true),
                HelperCommand.DumpTree(includeSystem = true),
            ),
            okExecutor.seen,
        )
    }

    @Test
    fun `screenshot returns jpeg bytes and headers`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("100", response.headers["X-Tea-Width"])
        assertEquals("200", response.headers["X-Tea-Height"])
        assertArrayEquals(byteArrayOf(1, 2, 3), response.bodyAsBytes())
    }

    @Test
    fun `click_screen forwards optional duration and expected geometry`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x":100,"y":200,"unit":"px","description":"Checkbox","duration_ms":700,"expected_width":1080,"expected_height":2400}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            HelperCommand.ClickScreen(100f, 200f, "px", "Checkbox", durationMs = 700L, expectedWidth = 1080, expectedHeight = 2400),
            okExecutor.seen.single(),
        )
    }

    @Test
    fun `wait_transient route returns matched and timed_out wire shapes`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            val wt = command as HelperCommand.WaitTransient
            if (wt.text == "保存成功") {
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "toast",
                    text = "保存成功",
                    elapsedMs = 42L,
                )
            } else if (wt.text == "已复制") {
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "notification",
                    text = "已复制",
                    elapsedMs = 18L,
                )
            } else {
                TransientWaitResponse(
                    matched = false,
                    timedOut = true,
                    elapsedMs = wt.timeoutMs ?: 3000L,
                )
            }
        }
        application { helperApi(executor) }

        val hit = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"保存成功","match_mode":"contains","timeout_ms":2500}""")
        }
        assertEquals(HttpStatusCode.OK, hit.status)
        assertEquals(
            """{"ok":true,"matched":true,"timed_out":false,"kind":"toast","text":"保存成功","elapsed_ms":42}""",
            hit.bodyAsText(),
        )
        assertEquals(
            HelperCommand.WaitTransient(text = "保存成功", matchMode = MatchMode.CONTAINS, timeoutMs = 2500L),
            executor.seen[0],
        )

        val notifHit = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"已复制","match_mode":"contains","timeout_ms":2500}""")
        }
        assertEquals(HttpStatusCode.OK, notifHit.status)
        assertEquals(
            """{"ok":true,"matched":true,"timed_out":false,"kind":"notification","text":"已复制","elapsed_ms":18}""",
            notifHit.bodyAsText(),
        )

        val miss = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"不会出现","match_mode":"exact","timeout_ms":1200}""")
        }
        assertEquals(HttpStatusCode.OK, miss.status)
        assertEquals(
            """{"ok":true,"matched":false,"timed_out":true,"elapsed_ms":1200}""",
            miss.bodyAsText(),
        )
        assertEquals(
            HelperCommand.WaitTransient(text = "不会出现", matchMode = MatchMode.EXACT, timeoutMs = 1200L),
            executor.seen[2],
        )
    }
}
