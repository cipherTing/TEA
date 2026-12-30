package dev.tea.androidhelper.helper

import android.os.Build
import dev.tea.androidhelper.helper.protocol.BoundsDto
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.ResolveTargetResponse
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
        application { helperApi(okExecutor, nowEpochMs = { 1_700_000_000_000L }) }
        val response = client.get("/ping")
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000,"supportsClickElementDuration":true,"supportsTargetedText":true}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `ping includes live display geometry when available and degrades cleanly on failure`() = testApplication {
        var geometryProvider: () -> DisplayGeometry? = {
            DisplayGeometry(width = 2400, height = 1080, rotation = 90)
        }
        application {
            helperApi(
                okExecutor,
                readDisplayGeometry = { geometryProvider() },
                nowEpochMs = { 1_700_000_000_000L },
            )
        }

        val populated = client.get("/ping")
        assertEquals(HttpStatusCode.OK, populated.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000,"width":2400,"height":1080,"rotation":90,"supportsClickElementDuration":true,"supportsTargetedText":true}""",
            populated.bodyAsText(),
        )

        geometryProvider = { throw IllegalStateException("window manager unavailable") }
        val failed = client.get("/ping")
        assertEquals(HttpStatusCode.OK, failed.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000,"supportsClickElementDuration":true,"supportsTargetedText":true}""",
            failed.bodyAsText(),
        )

        geometryProvider = { DisplayGeometry(width = 0, height = 1080, rotation = 0) }
        val nonPositive = client.get("/ping")
        assertEquals(HttpStatusCode.OK, nonPositive.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000,"supportsClickElementDuration":true,"supportsTargetedText":true}""",
            nonPositive.bodyAsText(),
        )
    }

    @Test
    fun `action_boundary requires auth and dispatches MarkActionBoundary`() = testApplication {
        application { helperApi(okExecutor) }

        val noToken = client.post("/action_boundary")
        assertEquals(HttpStatusCode.Unauthorized, noToken.status)

        TokenStore.set("t0")
        val wrongToken = client.post("/action_boundary") {
            header("X-Tea-Token", "bad")
        }
        assertEquals(HttpStatusCode.Unauthorized, wrongToken.status)

        val emptyBody = client.post("/action_boundary") {
            header("X-Tea-Token", "t0")
        }
        assertEquals(HttpStatusCode.OK, emptyBody.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", emptyBody.bodyAsText())

        val jsonBody = client.post("/action_boundary") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{}""")
        }
        assertEquals(HttpStatusCode.OK, jsonBody.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", jsonBody.bodyAsText())

        assertEquals(
            listOf(HelperCommand.MarkActionBoundary, HelperCommand.MarkActionBoundary),
            okExecutor.seen,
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
    fun `query token parameter without X-Tea-Token header is rejected`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen?token=t0") {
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
    fun `HelperCommandException with BAD_REQUEST returns HTTP 400`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(ErrorCode.BAD_REQUEST, "timeout_ms must be between 100 and 5000.")
        }
        application { helperApi(executor) }
        val response = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"Saved","timeout_ms":50}""")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"bad_request","message":"timeout_ms must be between 100 and 5000."}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `business error keeps the legacy 200 shape`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(ErrorCode.NO_FOCUS, "Target element @abc123 does not have input focus.")
        }
        application { helperApi(executor) }
        val response = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","text":"hi"}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"no_focus","message":"Target element @abc123 does not have input focus."}}""",
            response.bodyAsText(),
        )
        assertEquals(HelperCommand.SetText(ref = "@abc123", text = "hi", append = false), executor.seen.single())
    }

    @Test
    fun `text route requires non-null ref, rejects malformed payloads, and maps executor errors cleanly`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            val setText = command as HelperCommand.SetText
            when (setText.ref) {
                "@stale0" -> throw HelperCommandException(ErrorCode.STALE_ELEMENT, "Element ref '@stale0' is stale.")
                "@noedit" -> throw HelperCommandException(ErrorCode.NOT_EDITABLE, "Target element @noedit is not editable.")
                "@badref" -> throw HelperCommandException(ErrorCode.INVALID_ARGUMENT, "Invalid element ref '@badref'.")
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(executor) }

        for (payload in listOf("""{"text":" world"}""", """{"ref":null,"text":" world"}""")) {
            val missingRefRes = client.post("/text") {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(payload)
            }
            assertEquals(payload, HttpStatusCode.BadRequest, missingRefRes.status)
            assertEquals(
                """{"ok":false,"error":{"code":"invalid_argument","message":"ref is required for POST /text."}}""",
                missingRefRes.bodyAsText(),
            )
        }

        val missingTextRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123"}""")
        }
        assertEquals(HttpStatusCode.BadRequest, missingTextRes.status)
        assertTrue(missingTextRes.bodyAsText().contains("\"bad_request\""))

        val staleRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@stale0","text":"hi"}""")
        }
        assertEquals(HttpStatusCode.Conflict, staleRes.status)
        assertTrue(staleRes.bodyAsText().contains("\"stale_element\""))

        val notEditableRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@noedit","text":"hi"}""")
        }
        assertEquals(HttpStatusCode.OK, notEditableRes.status)
        assertEquals(
            """{"ok":false,"error":{"code":"not_editable","message":"Target element @noedit is not editable."}}""",
            notEditableRes.bodyAsText(),
        )

        val invalidArgRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@badref","text":"hi"}""")
        }
        assertEquals(HttpStatusCode.BadRequest, invalidArgRes.status)
        assertTrue(invalidArgRes.bodyAsText().contains("\"invalid_argument\""))

        val appendRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","text":" world","append":true}""")
        }
        assertEquals(HttpStatusCode.OK, appendRes.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", appendRes.bodyAsText())

        val clearRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","text":""}""")
        }
        assertEquals(HttpStatusCode.OK, clearRes.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", clearRes.bodyAsText())

        assertEquals(
            listOf(
                HelperCommand.SetText(ref = "@stale0", text = "hi", append = false),
                HelperCommand.SetText(ref = "@noedit", text = "hi", append = false),
                HelperCommand.SetText(ref = "@badref", text = "hi", append = false),
                HelperCommand.SetText(ref = "@abc123", text = " world", append = true),
                HelperCommand.SetText(ref = "@abc123", text = "", append = false),
            ),
            executor.seen,
        )
    }

    @Test
    fun `ref routes serialize warning on SimpleResponse when present and omit when null`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            when (command) {
                is HelperCommand.ClickElement -> if (command.durationMs == null) {
                    SimpleResponse(
                        detail = "clicked item",
                        warning = "example warning",
                    )
                } else {
                    SimpleResponse(
                        detail = "pressed item",
                        warning = null,
                    )
                }
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(executor) }

        val clickRes = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123"}""")
        }
        assertEquals(HttpStatusCode.OK, clickRes.status)
        assertEquals(
            """{"ok":true,"detail":"clicked item","warning":"example warning"}""",
            clickRes.bodyAsText(),
        )

        val timedPressRes = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","duration_ms":800}""")
        }
        assertEquals(HttpStatusCode.OK, timedPressRes.status)
        assertEquals("""{"ok":true,"detail":"pressed item"}""", timedPressRes.bodyAsText())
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
                    "Target element @abc123 rejected ACTION_SET_TEXT.",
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
            setBody("""{"ref":"@abc123","text":"abc"}""")
        }
        assertEquals(HttpStatusCode.OK, textRes.status)
        assertEquals(
            """{"ok":false,"error":{"code":"set_text_rejected","message":"Target element @abc123 rejected ACTION_SET_TEXT."}}""",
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
    fun `tree is passed through as plain text and forwards system and invisible query flags`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }

        val defaultRes = client.get("/tree") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, defaultRes.status)
        assertEquals("[1080x2400 rotation=0]\n- View [0,0][1080,2400]", defaultRes.bodyAsText())
        assertNull(defaultRes.headers["X-Tea-Width"])
        assertNull(defaultRes.headers["X-Tea-Height"])

        val oneRes = client.get("/tree?system=1") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, oneRes.status)

        val trueRes = client.get("/tree?system=true") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, trueRes.status)

        val invRes = client.get("/tree?invisible=1") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, invRes.status)

        val invFalseRes = client.get("/tree?invisible=0") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, invFalseRes.status)

        val invFalseWordRes = client.get("/tree?invisible=false") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, invFalseWordRes.status)

        val bothRes = client.get("/tree?system=1&invisible=true") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, bothRes.status)

        assertEquals(
            listOf(
                HelperCommand.DumpTree(includeSystem = false, includeInvisible = false),
                HelperCommand.DumpTree(includeSystem = true, includeInvisible = false),
                HelperCommand.DumpTree(includeSystem = true, includeInvisible = false),
                HelperCommand.DumpTree(includeSystem = false, includeInvisible = true),
                HelperCommand.DumpTree(includeSystem = false, includeInvisible = false),
                HelperCommand.DumpTree(includeSystem = false, includeInvisible = false),
                HelperCommand.DumpTree(includeSystem = true, includeInvisible = true),
            ),
            okExecutor.seen,
        )
    }

    @Test
    fun `screenshot returns jpeg bytes and headers and forwards quality only`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("100", response.headers["X-Tea-Width"])
        assertEquals("200", response.headers["X-Tea-Height"])
        assertArrayEquals(byteArrayOf(1, 2, 3), response.bodyAsBytes())

        val customQuality = client.get("/screenshot?quality=65&window=1") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, customQuality.status)
        assertEquals(
            listOf(
                HelperCommand.Screenshot(quality = 82),
                HelperCommand.Screenshot(quality = 65),
            ),
            okExecutor.seen,
        )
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

    @Test
    fun `onHostActivity fires on ping and every authenticated route except landing and skips unauthorized calls`() = testApplication {
        var activityCount = 0
        val executor = FakeExecutor { command ->
            when (command) {
                HelperCommand.Landing -> SimpleResponse(detail = "landed")
                is HelperCommand.DumpTree -> TreeText("[1080x2400 rotation=0]\n- View [0,0][1080,2400]")
                is HelperCommand.Screenshot -> ImageBytes(byteArrayOf(1, 2, 3), width = 100, height = 200)
                is HelperCommand.PollState -> StateResponse(nowEpochMs = 1L, keyboardVisible = false, events = emptyList())
                else -> SimpleResponse(detail = "ok")
            }
        }
        application {
            helperApi(
                executor = executor,
                onHostActivity = { activityCount += 1 },
            )
        }

        // Unauthenticated /ping counts as host activity (even before token is set).
        assertEquals(HttpStatusCode.OK, client.get("/ping").status)
        assertEquals(1, activityCount)

        // Rejected unauthenticated / wrong-token requests must NOT count as host activity.
        assertEquals(HttpStatusCode.Unauthorized, client.get("/tree").status)
        assertEquals(1, activityCount)

        TokenStore.set("t0")
        assertEquals(
            HttpStatusCode.Unauthorized,
            client.get("/tree") { header("X-Tea-Token", "wrong") }.status,
        )
        assertEquals(1, activityCount)

        // Every authenticated route except POST /landing invokes onHostActivity.
        val authedGets = listOf("/tree", "/screenshot", "/apps", "/state")
        for (path in authedGets) {
            val res = client.get(path) { header("X-Tea-Token", "t0") }
            assertEquals("GET $path", HttpStatusCode.OK, res.status)
        }
        assertEquals(1 + authedGets.size, activityCount)

        val authedPosts = listOf(
            "/action_boundary" to "{}",
            "/click_element" to """{"ref":"@abc123"}""",
            "/click_screen" to """{"x":1,"y":2,"description":"Save"}""",
            "/resolve_target" to """{"ref":"@abc123"}""",
            "/swipe" to """{"x1":1,"y1":2,"x2":3,"y2":4}""",
            "/text" to """{"ref":"@abc123","text":"hi"}""",
            "/key" to """{"key":"back","count":2}""",
            "/clipboard" to """{"text":"abc"}""",
            "/wait_transient" to """{"text":"Saved"}""",
        )
        for ((path, body) in authedPosts) {
            val res = client.post(path) {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(body)
            }
            assertEquals("POST $path", HttpStatusCode.OK, res.status)
        }
        val countBeforeLanding = 1 + authedGets.size + authedPosts.size
        assertEquals(countBeforeLanding, activityCount)

        // POST /landing must NOT invoke onHostActivity.
        val landing = client.post("/landing") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, landing.status)
        assertEquals("""{"ok":true,"detail":"landed"}""", landing.bodyAsText())
        assertEquals(countBeforeLanding, activityCount)
        assertEquals(HelperCommand.Landing, executor.seen.last())
    }

    @Test
    fun `tree parses windows query param and click endpoints forward optional offset_x and offset_y`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }

        val treeWithWindows = client.get("/tree?system=1&invisible=1&windows=w12,%20w34%20,") {
            header("X-Tea-Token", "t0")
        }
        assertEquals(HttpStatusCode.OK, treeWithWindows.status)

        val treeBlankWindows = client.get("/tree?windows=%20,%20") {
            header("X-Tea-Token", "t0")
        }
        assertEquals(HttpStatusCode.OK, treeBlankWindows.status)

        val clickRes = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","offset_x":0,"offset_y":-70}""")
        }
        assertEquals(HttpStatusCode.OK, clickRes.status)

        val timedClickRes = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","duration_ms":800,"offset_x":12.5,"offset_y":-24}""")
        }
        assertEquals(HttpStatusCode.OK, timedClickRes.status)

        val treeRepeatedWindows = client.get("/tree?windows=w12&windows=w34") {
            header("X-Tea-Token", "t0")
        }
        assertEquals(HttpStatusCode.OK, treeRepeatedWindows.status)

        val swipeDefaultRes = client.post("/swipe") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x1":100,"y1":800,"x2":100,"y2":200}""")
        }
        assertEquals(HttpStatusCode.OK, swipeDefaultRes.status)

        val scrollHoldRes = client.post("/swipe") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x1":100,"y1":800,"x2":100,"y2":200,"duration":450,"hold_end":true}""")
        }
        assertEquals(HttpStatusCode.OK, scrollHoldRes.status)

        assertEquals(
            listOf(
                HelperCommand.DumpTree(includeSystem = true, includeInvisible = true, windowFilter = setOf("w12", "w34")),
                HelperCommand.DumpTree(includeSystem = false, includeInvisible = false, windowFilter = null),
                HelperCommand.ClickElement(ref = "@abc123", offsetX = 0f, offsetY = -70f),
                HelperCommand.ClickElement(
                    ref = "@abc123",
                    durationMs = 800L,
                    offsetX = 12.5f,
                    offsetY = -24f,
                ),
                HelperCommand.DumpTree(includeSystem = false, includeInvisible = false, windowFilter = setOf("w12", "w34")),
                HelperCommand.Swipe(x1 = 100f, y1 = 800f, x2 = 100f, y2 = 200f, duration = null, holdEnd = false),
                HelperCommand.Swipe(x1 = 100f, y1 = 800f, x2 = 100f, y2 = 200f, duration = 450L, holdEnd = true),
            ),
            okExecutor.seen,
        )
    }

    @Test
    fun `click_element maps offset out-of-bounds INVALID_ARGUMENT to HTTP 400 and removed long_press_element returns 404`() = testApplication {
        TokenStore.set("t0")
        val invalidArgExecutor = CommandExecutor { command ->
            when (command) {
                is HelperCommand.ClickElement ->
                    throw HelperCommandException(
                        ErrorCode.INVALID_ARGUMENT,
                        "Offset click point (-1,120) is outside 1080x2400 pixels.",
                    )
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(invalidArgExecutor) }

        val res = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","offset_x":-20.1,"offset_y":0}""")
        }
        assertEquals(HttpStatusCode.BadRequest, res.status)
        assertEquals(
            """{"ok":false,"error":{"code":"invalid_argument","message":"Offset click point (-1,120) is outside 1080x2400 pixels."}}""",
            res.bodyAsText(),
        )

        val removed = client.post("/long_press_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","duration_ms":800}""")
        }
        assertEquals(HttpStatusCode.NotFound, removed.status)
    }

    @Test
    fun `click_element maps display-metrics fallback DISPLAY_METRICS_UNAVAILABLE to HTTP 500 instead of invalid_argument`() = testApplication {
        TokenStore.set("t0")
        val executor = CommandExecutor {
            throw HelperCommandException(
                ErrorCode.DISPLAY_METRICS_UNAVAILABLE,
                "Physical display dimensions unavailable for click offset.",
            )
        }
        application { helperApi(executor) }

        val res = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@abc123","offset_x":10,"offset_y":0}""")
        }
        assertEquals(HttpStatusCode.InternalServerError, res.status)
        assertEquals(
            """{"ok":false,"error":{"code":"display_metrics_unavailable","message":"Physical display dimensions unavailable for click offset."}}""",
            res.bodyAsText(),
        )
    }

    @Test
    fun `click_element validates optional duration_ms strictly as integer 40 to 10000 with invalid_argument`() = testApplication {
        TokenStore.set("t0")
        val seen = mutableListOf<HelperCommand>()
        val executor = CommandExecutor { command ->
            seen += command
            SimpleResponse(detail = "ok")
        }
        application { helperApi(executor) }

        val validPayloads = listOf(
            """{"ref":"@abc123"}""" to HelperCommand.ClickElement(ref = "@abc123", durationMs = null),
            """{"ref":"@abc123","duration_ms":40}""" to HelperCommand.ClickElement(ref = "@abc123", durationMs = 40L),
            """{"ref":"@abc123","duration_ms":10000}""" to HelperCommand.ClickElement(ref = "@abc123", durationMs = 10_000L),
        )
        for ((payload, expected) in validPayloads) {
            val res = client.post("/click_element") {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(payload)
            }
            assertEquals("valid $payload", HttpStatusCode.OK, res.status)
            assertEquals(expected, seen.last())
        }
        assertEquals(3, seen.size)

        val invalidPayloads = listOf(
            """{"ref":"@abc123","duration_ms":null}""",
            """{"ref":"@abc123","duration_ms":"800"}""",
            """{"ref":"@abc123","duration_ms":"40"}""",
            """{"ref":"@abc123","duration_ms":40.5}""",
            """{"ref":"@abc123","duration_ms":40.0}""",
            """{"ref":"@abc123","duration_ms":true}""",
            """{"ref":"@abc123","duration_ms":39}""",
            """{"ref":"@abc123","duration_ms":10001}""",
            """{"ref":"@abc123","duration_ms":-1}""",
            """{"ref":"@abc123","duration_ms":9223372036854775808}""",
            """{"ref":"@abc123","duration_ms":-9223372036854775809}""",
            """{"ref":"@abc123","duration_ms":9999999999999999999999}""",
            """{"ref":"@abc123","duration_ms":{}}""",
            """{"ref":"@abc123","duration_ms":[]}""",
        )
        for (payload in invalidPayloads) {
            val res = client.post("/click_element") {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(payload)
            }
            assertEquals("invalid $payload", HttpStatusCode.BadRequest, res.status)
            assertEquals(
                "invalid $payload",
                """{"ok":false,"error":{"code":"invalid_argument","message":"duration_ms must be an integer between 40 and 10000."}}""",
                res.bodyAsText(),
            )
        }
        assertEquals(3, seen.size)
    }

    @Test
    fun `click_screen validates optional duration_ms strictly as integer 40 to 10000 with invalid_argument`() = testApplication {
        TokenStore.set("t0")
        val seen = mutableListOf<HelperCommand>()
        val executor = CommandExecutor { command ->
            seen += command
            SimpleResponse(detail = "ok")
        }
        application { helperApi(executor) }

        val validPayloads = listOf(
            """{"x":100,"y":200,"description":"Save"}""" to HelperCommand.ClickScreen(100f, 200f, null, "Save", durationMs = null),
            """{"x":100,"y":200,"description":"Save","duration_ms":40}""" to HelperCommand.ClickScreen(100f, 200f, null, "Save", durationMs = 40L),
            """{"x":100,"y":200,"description":"Save","duration_ms":10000}""" to HelperCommand.ClickScreen(100f, 200f, null, "Save", durationMs = 10_000L),
        )
        for ((payload, expected) in validPayloads) {
            val res = client.post("/click_screen") {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(payload)
            }
            assertEquals("valid $payload", HttpStatusCode.OK, res.status)
            assertEquals(expected, seen.last())
        }
        assertEquals(3, seen.size)

        val invalidPayloads = listOf(
            """{"x":100,"y":200,"description":"Save","duration_ms":null}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":true}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":false}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":"800"}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":"40"}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":40.5}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":40.0}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":39}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":10001}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":0}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":-1}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":9223372036854775808}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":-9223372036854775809}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":{}}""",
            """{"x":100,"y":200,"description":"Save","duration_ms":[]}""",
        )
        for (payload in invalidPayloads) {
            val res = client.post("/click_screen") {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(payload)
            }
            assertEquals("invalid $payload", HttpStatusCode.BadRequest, res.status)
            assertEquals(
                "invalid $payload",
                """{"ok":false,"error":{"code":"invalid_argument","message":"duration_ms must be an integer between 40 and 10000."}}""",
                res.bodyAsText(),
            )
        }
        assertEquals(3, seen.size)

        val malformed = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("not json")
        }
        assertEquals(HttpStatusCode.BadRequest, malformed.status)
        assertTrue(malformed.bodyAsText().contains(""""code":"bad_request""""))

        val missingRequired = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"y":200,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.BadRequest, missingRequired.status)
        assertTrue(missingRequired.bodyAsText().contains(""""code":"bad_request""""))
        assertEquals(3, seen.size)
    }

    @Test
    fun `resolve_target, ref targeting on click_element, and 3-segment swipe options round trip`() = testApplication {
        TokenStore.set("t0")
        val seen = mutableListOf<HelperCommand>()
        val executor = CommandExecutor { command ->
            seen += command
            when (command) {
                is HelperCommand.ResolveTarget -> {
                    if (command.ref == "@stale0") {
                        throw HelperCommandException(ErrorCode.STALE_ELEMENT, "Element ref '@stale0' is stale.")
                    }
                    ResolveTargetResponse(
                        bounds = BoundsDto(left = 10, top = 20, right = 110, bottom = 80),
                        detail = "resolved ${command.ref}",
                    )
                }
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(executor) }

        val resolved = client.post("/resolve_target") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@7k2mpq"}""")
        }
        assertEquals(HttpStatusCode.OK, resolved.status)
        assertEquals(
            """{"ok":true,"bounds":{"left":10,"top":20,"right":110,"bottom":80},"detail":"resolved @7k2mpq"}""",
            resolved.bodyAsText(),
        )

        for (route in listOf("/click_element", "/resolve_target", "/text")) {
            for (payload in listOf(
                """{"selector":{"text":"Save"}}""",
                """{"ref":"@7k2mpq","selector":{}}""",
                """{"ref":"@7k2mpq","include_system_ui":false}""",
                """{}""",
            )) {
                val rejected = client.post(route) {
                    header("X-Tea-Token", "t0")
                    contentType(ContentType.Application.Json)
                    setBody(payload)
                }
                assertEquals("$route $payload", HttpStatusCode.BadRequest, rejected.status)
            }
        }
        assertEquals(1, seen.size)

        val stale = client.post("/resolve_target") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@stale0"}""")
        }
        assertEquals(HttpStatusCode.Conflict, stale.status)
        assertTrue(stale.bodyAsText().contains("\"stale_element\""))

        val clickRef = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@7k2mpq","offset_x":4,"offset_y":-6}""")
        }
        assertEquals(HttpStatusCode.OK, clickRef.status)

        val timedClickRef = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"ref":"@7k2mpq","duration_ms":650}""")
        }
        assertEquals(HttpStatusCode.OK, timedClickRef.status)

        val dragSwipe = client.post("/swipe") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x1":200,"y1":800,"x2":200,"y2":300,"duration":420,"hold_start_ms":550,"hold_end_ms":120}""")
        }
        assertEquals(HttpStatusCode.OK, dragSwipe.status)

        assertEquals(
            listOf(
                HelperCommand.ResolveTarget(ref = "@7k2mpq"),
                HelperCommand.ResolveTarget(ref = "@stale0"),
                HelperCommand.ClickElement(ref = "@7k2mpq", offsetX = 4f, offsetY = -6f),
                HelperCommand.ClickElement(ref = "@7k2mpq", durationMs = 650L),
                HelperCommand.Swipe(
                    x1 = 200f,
                    y1 = 800f,
                    x2 = 200f,
                    y2 = 300f,
                    duration = 420L,
                    holdStartMs = 550L,
                    holdEndMs = 120L,
                ),
            ),
            seen,
        )
    }
}
