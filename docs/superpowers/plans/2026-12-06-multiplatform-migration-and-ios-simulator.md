# TEA Multi-Platform Migration & iOS Simulator Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Migrate TEA's MCP server, Android Helper, Skills, and docs onto a platform-neutral `DeviceProvider` + platform-aware `tea_get_api_reference({ platform })` architecture while keeping Android 100% functional (`PlatformSchema` stays `["android"]`), and author the complete iOS Simulator Helper (`apps/ios-helper/`) and host provider (`mcp_server/src/device/ios-simulator.ts`) with full unit & compile verification (without booting or running a live simulator yet).

**Architecture:** Extract a `DeviceProvider` interface in `mcp_server/src/device/types.ts` so `Session`/`SessionManager`/`TeaKernel` are decoupled from `AndroidProvider`; split `guidance.ts` into a single-source platform-neutral core plus per-platform rules driven by `tea_get_api_reference({ platform })`; unify contract naming (`appId`, `matchLabel`, `matchType`, `app-id`/`label` in compact trees, `toast | notification` transients); and build the symmetric iOS Simulator stack (`TeaIosCore` pure Swift package + `TeaIosHelperUITests` XCTest runner + `IosSimulatorProvider` over `xcrun simctl` and loopback HTTP).

**Tech Stack:** TypeScript (Node.js 22+ ESM, strict, Vitest, `@modelcontextprotocol/sdk`, Zod v4), Kotlin (Android Framework SDK `minSdk 26` / `targetSdk 36`, Ktor CIO, JUnit), Swift 5.9+ (SwiftPM `TeaIosCore` + Xcode `XCTest` UI Testing Bundle + `Network.framework`), Python 3 (`unittest` for `check_notes.py`).

**Spec:** [docs/research/multiplatform-and-ios-simulator-design.md](../../research/multiplatform-and-ios-simulator-design.md)

## Global Constraints

- **Development-period platform gate:** Keep `PlatformSchema = z.enum(["android"])` in `mcp_server/src/params.ts` throughout this plan so external MCP callers only see `"android"` until live iOS Simulator verification is performed later. Internal types use `TargetPlatform = "android" | "ios"`.
- **No iOS real devices:** Target iOS Simulator only (`xcrun simctl`, `xcodebuild`, macOS `~/Library/Logs/DiagnosticReports/*.ips`); do not add real-device signing, RemoteXPC, `pymobiledevice3`, or `go-ios`.
- **Android stock behavior & generic app-list permission:** Keep existing MIUI `10022` branch intact while moving `ensureAppListPermission` into `AndroidProvider.prepare()`, AND extend it for non-MIUI devices that declare `com.android.permission.GET_INSTALLED_APPS` via standard `pm grant --user current <pkg> com.android.permission.GET_INSTALLED_APPS` + string appops `cmd appops set --user current <pkg> GET_INSTALLED_APPS allow` / `android:get_installed_apps allow` (AOSP `QUERY_ALL_PACKAGES` + `<queries>` are already declared in `AndroidManifest.xml`). Do NOT modify `AnchorContainerResolver.kt` or `HierarchyViewport.kt`.
- **Strict single-spelling contract (no legacy aliases):** Retire `package`, `matchContentDesc`, `matchClass`, `.package`, `.contentDesc`, and `announcement` completely; unknown keys fail with `[invalid_argument]`.
- **DSH single-primitive & honest engineering:** Zero implicit cross-channel fallback and zero hidden multi-step macros (iOS `inputText` is pure single-step append typing with no `Cmd+A + Delete` macro and no `append` parameter). Any iOS `swipe` safe-area clamping must emit an explicit `warning` stating requested vs executed pixel coordinates.
- **Coordinate contract:** All external APIs (`uiTree`, `parseTree`, `screenshot`, `fastFindByImage`, `click`, `swipe`) use physical pixels (`px`); iOS converts `pt * scale -> px` on tree output and `px / scale -> pt` on touch dispatch.
- **Platform-native diagnostics:** Keep Android `anr`/`anrs` untouched; iOS uses its own `watchdog`/`.ips` reporting without renaming Android terms.
- **Cross-artifact consistency (`AGENTS.md`):** Keep `mcp_server/src/`, `apps/android-helper/`, `skills/tea/`, `docs/development/`, and all test suites synchronized; verify `tools/list` schema readback after tool/schema edits.
- **Git rule (`AGENTS.md`):** NEVER run `git add`, `git commit`, `git push`, or any repo-mutating git command during execution without explicit per-turn user approval. Each task ends with test/build verification rather than an automatic commit.

## Review Focus

1. **`tea_get_api_reference` session override & missing-platform rejection:** Calling `tea_get_api_reference({ platform: "android" })` while an iOS session is active (or any non-matching `requestedPlatform !== active.platform`) MUST return the active session's platform reference plus an explicit mismatch warning; calling `tea_get_api_reference({})` with no active session MUST return `[invalid_argument]` error, never silently defaulting (pinned in Tasks 4 and 8).
2. **Strict rejection of retired contract keys:** Passing `package`, `matchContentDesc`, or `matchClass` to `openApp`, `closeApp`, `click`, `findElements`, `inputText`, or `swipe.within` MUST fail with `[invalid_argument]` listing only the new keys; `parseTree` MUST populate `.appId`/`.label` (not `.package`/`.contentDesc`) while preserving Android `clickable`/`longClickable`/`checkable`/`focusable`/`inputType` (pinned in Task 3).
3. **End-to-end `announcement` -> `notification` unification:** Android `TYPE_ANNOUNCEMENT`, `liveRegion`, and system `Notification` MUST all emit `kind: "notification"` in `/state` (`timeline:`) and match `/wait_transient` alongside `"toast"`, with zero `"announcement"` leaks in Kotlin or TypeScript (pinned in Tasks 2 and 3).
4. **iOS Simulator `px <-> pt` scaling & safe-area clamp warning honesty:** `TeaIosCore` and `IosSimulatorProvider` MUST multiply `frame (pt) * scale -> px` (with `value != placeholderValue -> text` on text inputs), divide `px / scale -> pt` on dispatch, clamp `swipe` endpoints into top/bottom safe areas, and surface a `warning` containing both requested and executed pixel coordinates whenever clamping occurred (pinned in Tasks 6 and 8).
5. **iOS DSH boundary & simulator discovery guards:** `IosSimulatorProvider` MUST fail listing candidate UDIDs when 0 or 2+ simulators are booted without `device` (never auto-booting), reject `openApp(appId, { entry })` with `invalid_argument`, reject `inputText({ append })` on iOS with `invalid_argument`, and reject `pressKey("back" | "recents" | "notifications")` with `unsupported_key` (pinned in Tasks 3 and 8).

---

## File Structure Map

### Modified Files (Multi-Platform Migration)
- `mcp_server/src/device/types.ts` — `TargetPlatform`, `PlatformCapabilities`, `PrepareResult`, `DeviceProvider`, `WatchdogReport`, platform-neutral `Connection`, `TransientWaitResult` (`"toast" | "notification"`).
- `mcp_server/src/device/android.ts` — `AndroidProvider implements DeviceProvider`, `AndroidConnection`, `prepare()` absorbs `ensureAppListPermission` returning `{ connection, warnings }`, `capabilities()`, `AppInfo.appId`, unified `notification` parsing.
- `mcp_server/src/session.ts` — `Session.provider: DeviceProvider`, `SessionManager` factory `(platform: TargetPlatform) => DeviceProvider`, `watchdog` log/event handling alongside `anr`.
- `mcp_server/src/params.ts` — `TargetPlatformSchema` (internal) vs `PlatformSchema = z.enum(["android"])` (external), `SELECTOR_KEYS` (`matchLabel`, `matchType`), `CloseAppParamsSchema` (`appId`), `TeaGetApiReferenceParamsSchema` (`platform?`).
- `mcp_server/src/reply.ts` — `AppInfo` uses `appId`.
- `mcp_server/src/tree-parser.ts` — Parses `app-id` -> `.appId`, `label` -> `.label`, optional iOS `hittable` & `value`; keeps Android flags.
- `mcp_server/src/timeline.ts` — Replaces `"announcement"` with `"notification"` in `EventKind`; adds `"watchdog"`.
- `mcp_server/src/failure.ts` — Adds `"unsupported_key"` and updates recovery wording (`matchLabel`/`matchType`).
- `mcp_server/src/run-dir.ts` — Adds `saveWatchdogLog` and neutralizes `notice()` wording.
- `mcp_server/src/kernel.ts` — Dynamic `getCapabilities()`, `appId` in `openApp`/`closeApp` + `supportsAppEntry` gate, `supportedKeys` gate in `pressKey`, `supportsInputAppend` gate in `inputText`, `ActionResult.warning` extraction in `runAction`, `KernelRunScope.watchdogs`.
- `mcp_server/src/repl/manager.ts` — Surfaces `scope.watchdogs` in `<system-reminder>` alongside `crashes`/`anrs`.
- `mcp_server/src/guidance.ts` — Single-source `CORE_GUIDANCE` + `PLATFORM_GUIDANCE["android"]` + `PLATFORM_GUIDANCE["ios"]`, `buildApiReference(server, platform, opts?)`.
- `mcp_server/src/tools.ts` — `tea_get_api_reference({ platform })` 3-state logic + session mismatch warning.
- `apps/android-helper/.../TreeDumper.kt` — Emits `app-id="..."` and `label="..."`.
- `apps/android-helper/.../HelperAccessibilityService.kt` & `TransientBuffer.kt` — Unifies `announcement` into `notification` and sets `WAITABLE_TRANSIENT_KINDS = setOf(KIND_TOAST, KIND_NOTIFICATION)`.
- `skills/tea/SKILL.md` & `docs/development/{mcp,helper-protocol,architecture,decisions,repo-layout}.md` — Cross-artifact sync.

### Created Files (iOS Simulator Stack)
- `apps/ios-helper/Packages/TeaIosCore/Package.swift` — Pure SwiftPM library + unit tests (compiles & runs `swift test` without a simulator).
- `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/{ProtocolModels,CompactTreeFormatter,SelectorMatcher,SafeAreaGeometry}.swift`
- `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/{CompactTreeFormatterTests,SelectorMatcherTests,SafeAreaGeometryTests}.swift`
- `apps/ios-helper/TeaIosHelper.xcodeproj/project.pbxproj` — Host app + `TeaIosHelperUITests` target linking `TeaIosCore`.
- `apps/ios-helper/Host/AppMain.swift` & `Info.plist` — Minimal empty host app for UI Testing bundle.
- `apps/ios-helper/Runner/{LoopbackHttpServer,XCTestDriver,TeaIosHelperUITests}.swift` & `Info.plist` — Unsigned XCTest runner HTTP server.
- `apps/ios-helper/scripts/build-simulator.sh` — Builds unsigned simulator `.xctestrun` bundle into cache dir.
- `mcp_server/src/device/ios-simulator.ts` — `IosSimulatorProvider implements DeviceProvider`.
- `mcp_server/test/ios-simulator.test.ts` — Complete unit tests for `IosSimulatorProvider` using mocked `simctl`/HTTP/`.ips` fixtures.

---

### Task 1: Platform-Neutral `DeviceProvider` Interface & `Session` Decoupling

**Files:**
- Modify: `mcp_server/src/device/types.ts:1-176`
- Modify: `mcp_server/src/device/android.ts:15-35,270-310,765-982`
- Modify: `mcp_server/src/session.ts:1-100,164-395`
- Modify: `mcp_server/src/run-dir.ts:182-265`
- Modify: `mcp_server/src/params.ts:1-26`
- Modify: `mcp_server/src/repl/manager.ts:740-775` (and `collectReminders`)
- Test: `mcp_server/test/core.test.ts`, `mcp_server/test/cancellation.test.ts`, `mcp_server/test/repl-kernel.test.ts`, `mcp_server/test/tools-and-e2e.test.ts`

**Interfaces:**
- Produces in `mcp_server/src/device/types.ts`:
  - `export type TargetPlatform = "android" | "ios";`
  - `export interface PlatformCapabilities { readonly platform: TargetPlatform; readonly supportedKeys: readonly PressKey[]; readonly supportsAppEntry: boolean; readonly supportsInputAppend: boolean; readonly transientKinds: readonly ("toast" | "notification")[]; readonly treeExtraFields: readonly string[]; }`
  - `export interface PrepareResult { connection: Connection; warnings: string[]; }`
  - `export interface WatchdogReport { timestampMs: number; app: string; pid: number | null; terminationCode: string; reason: string; stack: string[]; }`
  - `export interface DeviceProvider { readonly platform: TargetPlatform; capabilities(): PlatformCapabilities; prepare(requested?: string | null): Promise<PrepareResult>; dispose?(c: Connection): Promise<void>; deviceEpochMs(c: Connection): Promise<number | null>; page(c: Connection): Promise<string | null>; tree(c: Connection, system?: boolean): Promise<string>; shot(c: Connection): Promise<Frame>; apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]>; launch(c: Connection, appId: string, entry?: string): Promise<string>; stop(c: Connection, appId: string): Promise<void>; openUrl(c: Connection, rawUrl: string): Promise<string>; paste(c: Connection, text: string): Promise<string>; pressKey(c: Connection, key: PressKey, count?: number): Promise<string>; perform(c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string>; waitTransient(c: Connection, body: { text: string; match_mode: string; timeout_ms: number }): Promise<TransientWaitResult>; uiSignals(c: Connection): Promise<UiSignals>; pollCrashes(c: Connection, sinceEpochMs: number): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }>; pollSystemEvents(c: Connection, sinceEpochMs: number, trackedPackages: ReadonlySet<string>, lastKnownPage: string | null, envBaseline: EnvBaseline): Promise<DeviceEventBatch>; }`
  - `export interface Connection { serial: string; token: string; refreshing?: Promise<void> | null; }` (no `sdkInt` on base `Connection`)
  - `DeviceEventBatch` adds optional `watchdogs?: WatchdogReport[];`
- Produces in `mcp_server/src/session.ts`:
  - `SessionManager(providerFactory?: (platform: TargetPlatform) => DeviceProvider)`
  - `SessionManager.start(params: Omit<PreflightParams, "platform"> & { platform: TargetPlatform }, signal?: AbortSignal)` (internal type accepts `TargetPlatform` so iOS sessions can be unit-tested while external MCP `preflight` stays gated by `PlatformSchema = z.enum(["android"])`)
  - `Session.platform: TargetPlatform`, `Session.provider: DeviceProvider`

- [ ] **Step 1: Write failing tests for `DeviceProvider` decoupling and `prepare()` warning propagation**

Add a test in `mcp_server/test/core.test.ts` verifying:
```ts
it("SessionManager routes via providerFactory(platform) and collects prepare() warnings without calling ensureAppListPermission", async () => {
  const seenPlatforms: string[] = [];
  const fakeProvider: DeviceProvider = {
    platform: "android",
    capabilities: () => ({
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      transientKinds: ["toast", "notification"],
      treeExtraFields: ["clickable", "longClickable", "checkable", "focusable", "inputType"],
    }),
    prepare: async () => ({
      connection: { serial: "emu-1", token: "tok" },
      warnings: ["Application names may be unavailable in listApps: denied"],
    }),
    // ... minimal stubs for page/deviceEpochMs/etc.
  };
  const sm = new SessionManager((platform) => {
    seenPlatforms.push(platform);
    return fakeProvider;
  });
  const { session } = await sm.start({
    platform: "android",
    goal: "test",
    workspace_root: tmpDir,
  });
  expect(seenPlatforms).toEqual(["android"]);
  expect(session.warnings).toContain("Application names may be unavailable in listApps: denied");
  expect("ensureAppListPermission" in fakeProvider).toBe(false);
  sm.stop();
});
```

- [ ] **Step 2: Run the new test to verify it fails**

Run: `npm --workspace mcp_server test -- test/core.test.ts`
Expected: FAIL because `DeviceProvider` is not exported from `device/types.ts` and `SessionManager.start()` still invokes `provider.ensureAppListPermission`.

- [ ] **Step 3: Define `DeviceProvider`, `TargetPlatform`, `PlatformCapabilities`, `PrepareResult`, and `WatchdogReport` in `mcp_server/src/device/types.ts`**

Add the types listed in **Interfaces**, remove `sdkInt` from `Connection`, add `formatWatchdogLogFile` & `formatWatchdogDetail` mirroring `formatAnrLogFile` / `formatAnrDetail`, and add optional `watchdogs?: WatchdogReport[]` to `DeviceEventBatch`. Also add `saveWatchdogLog(content: string): SavedRunFile` in `mcp_server/src/run-dir.ts` (prefix `"watchdog"`).

- [ ] **Step 4: Implement `DeviceProvider` on `AndroidProvider` in `mcp_server/src/device/android.ts`**

- Introduce `export interface AndroidConnection extends Connection { sdkInt?: number | null; }`.
- Implement `readonly platform = "android" as const` and `capabilities(): PlatformCapabilities`.
- Update `prepare(requested?: string | null): Promise<PrepareResult>` to return `{ connection, warnings }`, moving `ensureAppListPermission(connection)` inside `AndroidProvider.prepare()`:
  - If device `pm list permissions -f -d` declares `com.android.permission.GET_INSTALLED_APPS` under `package:com.lbe.security.miui`, keep the existing `MIUIOP(10022)` get/set check verbatim;
  - If device declares `com.android.permission.GET_INSTALLED_APPS` under any other package (ColorOS / OriginOS / MagicOS / HarmonyOS, etc.), attempt standard `pm grant --user current ${HELPER_PKG} com.android.permission.GET_INSTALLED_APPS` plus string appops `cmd appops set --user current ${HELPER_PKG} GET_INSTALLED_APPS allow` and `cmd appops set --user current ${HELPER_PKG} android:get_installed_apps allow` (best-effort; record warning if none succeeded without aborting `prepare()`);
  - If device is standard AOSP (does not declare `GET_INSTALLED_APPS` dangerous permission), no-op since `QUERY_ALL_PACKAGES` + `<queries>` in `AndroidManifest.xml` are already granted at install time.
- Add unit tests in `mcp_server/test/android.test.ts` covering all three branches (AOSP no-op, MIUI `10022`, and generic non-MIUI `GET_INSTALLED_APPS` `pm grant` + `appops`).

- [ ] **Step 5: Refactor `Session` and `SessionManager` in `mcp_server/src/session.ts` and watchdog reminder support in `mcp_server/src/kernel.ts` & `mcp_server/src/repl/manager.ts`**

- Replace `AndroidProvider` type references in `session.ts` with `DeviceProvider` and `TargetPlatform`.
- Change `SessionManager` constructor to accept `providerFactory: (platform: TargetPlatform) => DeviceProvider = (platform) => createDefaultProvider(platform)` (initially instantiating `AndroidProvider` for `"android"` and throwing `DeviceError.failure("invalid_argument", ...)` for unsupported platforms).
- Remove the `provider.ensureAppListPermission` call from `SessionManager.start()`, merging `prepareResult.warnings` into `warnings`.
- In `Session.pollDeviceEvents()`, handle `sysBatch.watchdogs ?? []` using `runDir.saveWatchdogLog(...)` and emit `kind: "watchdog"` events (while keeping `anrs` untouched for Android). Call `provider.dispose?.(connection)` in `Session.close()` (best-effort, non-blocking).
- In `KernelRunScope` (`kernel.ts`) and `ReplManager.collectReminders` (`repl/manager.ts`), record `watchdogs: string[]` alongside `crashes` and `anrs` and render iOS watchdog reminders cleanly without altering Android ANR text.
- Update mock providers in `test/cancellation.test.ts`, `test/repl-kernel.test.ts`, `test/tools-and-e2e.test.ts` to implement `DeviceProvider` (`prepare()` returning `{ connection, warnings: [] }`, `capabilities()`).

- [ ] **Step 6: Run Vitest suite to verify Task 1 passes**

Run: `npm --workspace mcp_server test`
Expected: All Vitest test files PASS.

---

### Task 2: Android Helper Contract Alignment (`app-id`/`label` & Unified `notification`)

**Files:**
- Modify: `apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/TreeDumper.kt:460-515`
- Modify: `apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/HelperAccessibilityService.kt:70-125`
- Modify: `apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/TransientBuffer.kt:189-205`
- Test: `apps/android-helper/app/src/test/java/dev/tea/androidhelper/helper/TreeAndTransientTest.kt`, `apps/android-helper/app/src/test/java/dev/tea/androidhelper/helper/HelperApiTest.kt`

**Interfaces:**
- Produces in compact tree text format (`GET /tree` & `POST /find_elements`):
  - Node attributes emit `app-id="..."` (replacing `package="..."`) and `label="..."` (replacing `content-desc="..."`).
- Produces in `/state` and `/wait_transient`:
  - `kind` values for waitable transients are strictly `"toast"` and `"notification"` (no `"announcement"`).
  - `TYPE_ANNOUNCEMENT`, `liveRegion`, and system `Notification` all record under `KIND_NOTIFICATION` and wake `/wait_transient` waiters.

- [ ] **Step 1: Update/add failing Kotlin unit tests in `TreeAndTransientTest.kt` and `HelperApiTest.kt`**

Add/update assertions checking:
- `TreeDumper.formatCompact` emits `app-id="com.example.app"` and `label="More options"` (and never `package=` or `content-desc=`).
- `TransientBuffer.awaitMatch` wakes on BOTH `KIND_TOAST` and `KIND_NOTIFICATION` (covering announcements, live-region updates, and system notifications), returning `kind == "notification"` for non-toast entries.
- `HelperApiTest` verifies `/wait_transient` returns `"kind":"notification"` and `/state` emits `"kind":"notification"`.

- [ ] **Step 2: Run Gradle unit tests to verify they fail**

Run: `cd apps/android-helper && ./gradlew testDebugUnitTest`
Expected: FAIL on assertions expecting `app-id=`, `label=`, and `notification` waking `awaitMatch`.

- [ ] **Step 3: Update `TreeDumper.kt`, `HelperAccessibilityService.kt`, and `TransientBuffer.kt`**

- In `TreeDumper.kt`: change `appendQuotedAttr(out, "package", node.packageName)` to `appendQuotedAttr(out, "app-id", node.packageName)` and `appendQuotedAttr(out, "content-desc", node.contentDesc)` to `appendQuotedAttr(out, "label", node.contentDesc)`.
- In `TransientBuffer.kt`: remove `KIND_ANNOUNCEMENT` and set `WAITABLE_TRANSIENT_KINDS = setOf(KIND_TOAST, KIND_NOTIFICATION)`.
- In `HelperAccessibilityService.kt`: change the two `TransientBuffer.KIND_ANNOUNCEMENT` calls (`TYPE_ANNOUNCEMENT` and `liveRegion`) to `TransientBuffer.KIND_NOTIFICATION`.
- Confirm `AnchorContainerResolver.kt` and `HierarchyViewport.kt` are NOT modified.

- [ ] **Step 4: Run Gradle unit tests and debug APK build to verify pass**

Run: `cd apps/android-helper && ./gradlew testDebugUnitTest assembleDebug`
Expected: `BUILD SUCCESSFUL`, all JUnit tests PASS.

---

### Task 3: MCP Runtime Contract Rename, Unified `notification`, Dynamic Capabilities & Platform Gates

**Files:**
- Modify: `mcp_server/src/params.ts:1-235`
- Modify: `mcp_server/src/reply.ts:20-80`
- Modify: `mcp_server/src/tree-parser.ts:20-56,330-390`
- Modify: `mcp_server/src/timeline.ts:1-60`
- Modify: `mcp_server/src/failure.ts:1-85`
- Modify: `mcp_server/src/device/types.ts:15-22`
- Modify: `mcp_server/src/device/android.ts:1204-1260,2500-2599`
- Modify: `mcp_server/src/kernel.ts:921-1060,1562-1627,2124-2171,2240-2346,2444-2509`
- Test: `mcp_server/test/tree-parser.test.ts`, `mcp_server/test/android.test.ts`, `mcp_server/test/core.test.ts`, `mcp_server/test/repl-kernel.test.ts`

**Interfaces:**
- Consumes: `DeviceProvider.capabilities()` and `TargetPlatform` from Task 1; `app-id`/`label` tree text and `toast|notification` transients from Task 2.
- Produces:
  - `SELECTOR_KEYS = ["matchText", "matchLabel", "matchType", "matchId", "anchorText", "matchIndex", "matchMode"] as const`
  - `AppInfo = { appId: string; name: string | null; entries?: string[] }`
  - `ParsedUiNode` exposes `appId?: string`, `label?: string`, `value?: string`, `hittable?: boolean` (and drops `package`/`contentDesc`; keeps Android `clickable`/`longClickable`/`checkable`/`focusable`/`inputType`).
  - `EventKind` removes `"announcement"` and adds `"watchdog"`.
  - `TransientWaitResult.kind?: "toast" | "notification"`.
  - `FailureCode` adds `"unsupported_key"`.
  - `TeaKernel.getCapabilities()` returns `{ platform: TargetPlatform | null; activeSession: boolean; currentPage: string | null; runDir: string | null; visionConfigured: boolean; supportedKeys: readonly PressKey[]; supportsAppEntry: boolean; supportsInputAppend: boolean; methods: string[] }`.
  - `ActionResult = { dispatched: true; detail?: string; warning?: string }`.

- [ ] **Step 1: Write failing tests pinning every renamed contract field and platform gate**

Add/update tests covering:
- `tree-parser.test.ts`: parses `app-id="com.demo" label="Close" value="50%" hittable` into `.appId`, `.label`, `.value`, `.hittable`; verifies `.package` and `.contentDesc` are absent; verifies Android flags (`clickable`, `longClickable`, `checkable`, `focusable`, `inputType`) still parse accurately.
- `repl-kernel.test.ts`:
  - Rejects retired keys `openApp({ package: "com.x" })`, `closeApp({ package: "com.x" })`, `click({ matchContentDesc: "x" })`, `findElements({ matchClass: "Button" })` with `[invalid_argument]`.
  - Accepts `openApp({ appId: "com.x" })`, `closeApp({ appId: "com.x" })`, `click({ matchLabel: "x", matchType: "Button" })`; `listApps()` returns `{ appId, name, entries? }`.
  - `getCapabilities()` returns `platform: null` when offline, `"android"` during an Android session, and `"ios"` with `supportedKeys: ["home", "enter", "backspace"]` during a mock iOS session.
  - On a mock iOS provider session: `openApp("com.x", { entry: "Main" })` fails `[invalid_argument]`; `inputText({ value: "hi", append: true })` fails `[invalid_argument]`; `pressKey("back")` fails `[unsupported_key]`.
  - `runAction` surfaces `warning` from JSON `{"ok":true,"warning":"Swipe clamped..."}` on `ActionResult.warning` AND in `timeline:`.
  - `waitTransient` returns `kind: "notification"` and `timeline:` contains no `"announcement"` kind.

- [ ] **Step 2: Run Vitest to verify tests fail**

Run: `npm --workspace mcp_server test -- test/tree-parser.test.ts test/repl-kernel.test.ts`
Expected: FAIL on renamed keys, `app-id`/`label` parsing, and platform capability gates.

- [ ] **Step 3: Implement contract updates in `params.ts`, `reply.ts`, `tree-parser.ts`, `timeline.ts`, `failure.ts`, `device/types.ts`, `device/android.ts`, and `kernel.ts`**

- `params.ts`: rename `matchContentDesc` -> `matchLabel`, `matchClass` -> `matchType` in `SELECTOR_KEYS`, `MatchCriteria`, `extractSelector`, `isCriteriaEmpty`, `wireCriteria`, `describeCriteria`; rename `CloseAppParamsSchema` key `package` -> `appId`; add `TeaGetApiReferenceParamsSchema = z.object({ platform: PlatformSchema.optional().describe("Target platform for the API reference. Ignored when an active session exists; required when no session is active.") })`.
- `reply.ts`: rename `AppInfo.package` -> `AppInfo.appId` and update `scoreAppMatch` / `filterAppsByQuery`.
- `tree-parser.ts`: parse `app-id` -> `node.appId`, `label` -> `node.label`, `value` -> `node.value`, flag `hittable` -> `node.hittable` (only set `hittable: true` when flag present so Android nodes aren't polluted with false `hittable`), remove `package`/`contentDesc` assignments.
- `timeline.ts`: replace `"announcement"` with `"notification"` in `EventKind`; add `"watchdog"`; format `watchdog` cleanly in timeline output; allow pure `bundleId` (no `/`) in `shortenActivityName` / `formatPageTransition`.
- `failure.ts`: add `"unsupported_key"` catalog entry; update `ambiguous_element` suggestion to `matchType` / `matchLabel`.
- `device/types.ts` & `device/android.ts`: narrow `TransientWaitResult.kind` to `"toast" | "notification"`; update `installedApps` to emit `appId`; update `parseUiSignals` and `parseTransientWaitResult` to accept `"toast" | "notification"` (mapping any legacy `"announcement"` string defensively only if needed, or strictly `"notification"` since Task 2 updated the Helper).
- `kernel.ts`:
  - `getCapabilities()`: read `active?.platform ?? null` and `active?.provider.capabilities()`.
  - `openApp` / `closeApp`: accept `appId` (reject `package`); if `entry` is provided and `!session.provider.capabilities().supportsAppEntry`, throw `[invalid_argument]`.
  - `inputText`: if `obj.append !== undefined && !session.provider.capabilities().supportsInputAppend`, throw `[invalid_argument]` explaining iOS `inputText` is single-step append typing without `append`.
  - `pressKey`: if `!session.provider.capabilities().supportedKeys.includes(key)`, throw `DeviceError.failure("unsupported_key", ...)`.
  - `runAction`: parse JSON `{ detail?, warning? }` when `trimmed.startsWith("{")` and return `{ dispatched: true, ...(detail ? { detail } : {}), ...(warning ? { warning } : {}) }`; append warning summary into timeline/trace when present.

- [ ] **Step 4: Run full Vitest suite to verify Task 3 passes**

Run: `npm --workspace mcp_server test`
Expected: All Vitest tests PASS.

---

### Task 4: Platform-Aware `tea_get_api_reference({ platform })` & Android/iOS Reference Modules

**Files:**
- Modify: `mcp_server/src/guidance.ts:1-187`
- Modify: `mcp_server/src/tools.ts:267-300`
- Modify: `mcp_server/src/run-dir.ts:182-192`
- Test: `mcp_server/test/tools-and-e2e.test.ts`, `mcp_server/test/core.test.ts`

**Interfaces:**
- Consumes: `TargetPlatform` (Task 1), `TeaGetApiReferenceParamsSchema` (Task 3).
- Produces in `mcp_server/src/guidance.ts`:
  - `export function buildApiReference(server: TeaServer, platform: TargetPlatform, opts?: { requestedPlatform?: TargetPlatform }): string`
  - `SERVER_INSTRUCTIONS` updated (still `<= 600` chars, platform-neutral) to reflect `tea_get_api_reference({ platform })`.

- [ ] **Step 1: Write failing tests for all 4 `tea_get_api_reference` states and both platform docs**

Add tests in `mcp_server/test/tools-and-e2e.test.ts` and `mcp_server/test/core.test.ts`:
- Calling `tea_get_api_reference({})` with **no active session** returns `isError: true` containing `[invalid_argument]`.
- Calling `tea_get_api_reference({ platform: "android" })` with **no active session** returns `isError: false`, includes `appId` (noting Android package name), `matchLabel`, `matchType`, `ACTION_SET_TEXT`, `back`/`recents`/`notifications`, `toast` | `notification`, and Android `parseTree` fields (`clickable`, `inputType`).
- Calling `tea_get_api_reference({})` **with an active Android session** succeeds using the session's platform.
- Calling `tea_get_api_reference({ platform: "android" })` while an injected active `"ios"` session exists (exercising the real MCP handler through `PlatformSchema = z.enum(["android"])`) returns the **active iOS** reference AND prepends an explicit mismatch notice naming both `"android"` and `"ios"`; also unit-test `buildApiReference(server, "android", { requestedPlatform: "ios" })` directly.
- Direct unit test of `buildApiReference(server, "ios")`: confirms it states `appId` = iOS bundle ID, lists only `home` | `enter` | `backspace` for `pressKey`, documents single-step append `inputText` (no `append` option, explicit `tea.paste` for Chinese/long text), documents `hittable`/`value` and `SpringBoard` window merge, documents `swipe` safe-area clamping warning, documents `page` = foreground `bundleId`, and contains ZERO Android-only leaks (`ACTION_SET_TEXT`, `recents`, `notifications`, `entries`, `ANR`).
- Confirm `SERVER_INSTRUCTIONS.length <= 600`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --workspace mcp_server test -- test/tools-and-e2e.test.ts test/core.test.ts`
Expected: FAIL because `tea_get_api_reference` currently accepts `{}` offline and `buildApiReference` does not take `platform`.

- [ ] **Step 3: Refactor `mcp_server/src/guidance.ts` and update `tea_get_api_reference` in `mcp_server/src/tools.ts`**

- Split `guidance.ts` into single-source sections:
  - `CORE_INVARIANTS_AND_GLOBALS`: platform-neutral invariants, Worker globals, `parseTree` common fields (`.appId`, `.label`, `.text`, `.id`, `.hint`, `.bounds`, `.visible`, `.clipped`, `.clippedEdges`, `.enabled`, `.checked`, `.focused`, `.selected`, `.password`), UI tree annotations, `tea.map.*`, `tea.getCapabilities()`, `Selector` (`matchText`, `matchLabel`, `matchType`, `matchId`, `anchorText`, `matchIndex`, `matchMode`), portable regex subset.
  - `ANDROID_PLATFORM_SECTION`: exact Android `tea.*` signatures (`openApp(appId, { entry? })`, `listApps` returning `appId`/`entries?`, `inputText` `ACTION_SET_TEXT` with `append?`, `pressKey` 6 keys, `waitTransient` `toast | notification`), Android `parseTree` extra fields (`clickable`, `longClickable`, `checkable`, `focusable`, `inputType`), `page` = `pkg/Activity`, Crash & ANR reminders, and explicit note `appId` = Android package name.
  - `IOS_PLATFORM_SECTION`: exact iOS Simulator `tea.*` signatures (`openApp(appId)` without `entry`, `listApps` without `entries`, DSH single-step append `inputText` without `append` + guidance to use `tea.paste` for Chinese/long text, `pressKey` `home | enter | backspace`, `waitTransient` `notification`), iOS `parseTree` extra fields (`hittable`, `value`), `SpringBoard` window merge, `swipe` safe-area clamping & `warning`, `page` = foreground `bundleId`, `.ips` Crash & Watchdog reminders, and explicit note `appId` = iOS bundle ID.
  - `VISION_*` and `RECOVERY_GUIDANCE` (include `unsupported_key` and updated `matchLabel`/`matchType` wording).
- In `tools.ts`:
  - Read `active = server.sessions.getActive()`.
  - If `active && !active.closed`: target = `active.platform`; if `parsed.data.platform && parsed.data.platform !== active.platform`, pass `{ requestedPlatform: parsed.data.platform }` so `buildApiReference` prepends a clear mismatch reminder.
  - Else if `parsed.data.platform`: target = `parsed.data.platform`.
  - Else: return `errorReply(errorDetail(DeviceError.failure("invalid_argument", "tea_get_api_reference requires `platform` when no device session is active (or call `preflight` first)."), "tea_get_api_reference"))`.
- Update `RunDir.notice()` in `run-dir.ts` so it says `"diagnostic logs"` rather than hardcoding `"crash/ANR logs"`.

- [ ] **Step 4: Run Vitest suite to verify Task 4 passes**

Run: `npm --workspace mcp_server test`
Expected: All Vitest tests PASS.

---

### Task 5: Cross-Artifact Sync (`skills/tea/`, `docs/development/`) & Android Migration Verification

**Files:**
- Modify: `skills/tea/SKILL.md`
- Modify: `docs/development/mcp.md`
- Modify: `docs/development/helper-protocol.md`
- Modify: `docs/development/architecture.md`
- Modify: `docs/development/decisions.md`
- Modify: `docs/development/repo-layout.md`

**Interfaces:**
- Consumes: Finalized MCP contracts from Tasks 1–4.
- Produces: Synchronized Skills and `docs/development/` specs with zero stale identifiers.

- [ ] **Step 1: Update `skills/tea/SKILL.md`**

- Update line 8 to note passing `platform` when calling `tea_get_api_reference` before `preflight` (or calling without args once a session is active).
- Update example JS patterns (lines 88–90, 116–118) replacing `n.contentDesc` with `n.label` (and keeping `n.clickable` or `n.clickable || n.hittable`).
- Confirm zero references to `matchContentDesc`, `matchClass`, `contentDesc`, or `announcement`.

- [ ] **Step 2: Synchronize `docs/development/{mcp,helper-protocol,architecture,decisions,repo-layout}.md`**

Update all five development docs to match the exact post-Task-4 implementation:
- `DeviceProvider` abstraction (`device/types.ts`) & `AndroidProvider.prepare()` owning permission checks;
- `tea_get_api_reference({ platform })` 3-state behavior;
- `appId`, `matchLabel`, `matchType`, `app-id`/`label` in compact tree, `toast | notification` unification;
- `PlatformSchema` currently still exposing `["android"]` until live iOS Simulator verification.

- [ ] **Step 3: Build, run all test suites, read back live `tools/list`, and run stale-keyword scan**

Run:
1. `npm run build`
2. `npm test`
3. `python3 -m unittest discover -s tests -p "test_*.py" -v`
4. `cd apps/android-helper && ./gradlew testDebugUnitTest assembleDebug`
5. Live `tools/list` schema readback check via `node` spawning `mcp_server/dist/main.js`: verify `preflight.inputSchema.properties.platform.enum` is `["android"]`, `tea_get_api_reference.inputSchema.properties.platform` exists, and no tool description leaks platform-specific wording inappropriately.
6. `rg -n "matchContentDesc|matchClass|contentDesc|content-desc|\bannouncement\b" mcp_server/src apps/android-helper/app/src skills docs/development`
Expected: Zero hits in `mcp_server/src`, `apps/android-helper/app/src`, `skills`, and `docs/development` (other than explicit historical changelog notes in `decisions.md` if any — prefer clean present-tense contract with zero stale hits). All tests PASS.

---

### Task 6: iOS Simulator Helper Pure Swift Core (`apps/ios-helper/Packages/TeaIosCore/`)

**Files:**
- Create: `apps/ios-helper/Packages/TeaIosCore/Package.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ProtocolModels.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/CompactTreeFormatter.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/SelectorMatcher.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/SafeAreaGeometry.swift`
- Test: `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/CompactTreeFormatterTests.swift`
- Test: `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/SelectorMatcherTests.swift`
- Test: `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/SafeAreaGeometryTests.swift`

**Interfaces:**
- Produces Swift library `TeaIosCore` (macOS 13+ / iOS 15+ compatible pure Swift, zero `XCTest` UI dependency so `swift test` runs directly on macOS host):
  - `public struct IosRectPt`, `public struct PixelBounds`, `public struct IosWindowSnapshot`, `public struct IosUiNode`
  - `public enum CompactTreeFormatter`:
    - `public static func format(windows: [IosWindowSnapshot], screenWidthPt: Double, screenHeightPt: Double, scale: Double, rotation: Int, collapseOffscreen: Bool) -> String`
    - Maps `frame (pt) * scale -> px` (with `crossProcessWindowOffset` applied before scaling), maps display/button `label -> text`, maps input (`TextField`/`SecureTextField`/`SearchField`/`TextView`) `placeholderValue -> hint` and `value != placeholderValue -> text`, maps `Switch` `value == "1" -> checked`, preserves `value` & `hittable` attributes, emits `app-id="..."`, `label="..."`, directional `clipped=<edges>`, and `... off-screen <dir> (N)`.
  - `public struct ElementSelector: Codable`: `text`, `label`, `element_type`, `id`, `anchor_text`, `index`, `match_mode`, `include_system_ui`
  - `public enum SelectorMatcher`:
    - `public static func match(selector: ElementSelector, windows: [IosWindowSnapshot], scale: Double, screenWidthPx: Int, screenHeightPx: Int) -> MatchOutcome` (handles `exact`/`contains`/`regex` case-insensitive + dot-matches-all, `anchor_text` stopping at `ScrollView`/`Table`/`CollectionView`/`WebView`/`Cell` or screen-size thresholds, `closest()` fuzzy suggestions, ambiguity listing top 8).
  - `public struct SafeAreaInsetsPx`: `top`, `bottom`, `left`, `right`
  - `public enum SafeAreaGeometry`:
    - `public static func clampSwipe(x1: Int, y1: Int, x2: Int, y2: Int, screenWidthPx: Int, screenHeightPx: Int, insets: SafeAreaInsetsPx) -> (x1: Int, y1: Int, x2: Int, y2: Int, warning: String?)`
    - `public static func pxToPt(_ px: Int, scale: Double) -> Double`
  - `ProtocolModels.swift`: `Codable` DTOs for all helper routes & closed error code set (`bad_request`, `no_focus`, `not_editable`, `key_failed`, `unsupported_key`, `interrupted`, `display_metrics_unavailable`, `screen_geometry_changed`, `no_token_set`, `unauthorized`, `internal`, `invalid_selector`, `element_not_found`, `ambiguous_element`, `element_index_out_of_range`, `target_occluded`).

- [ ] **Step 1: Scaffold `Package.swift` and write failing `TeaIosCoreTests`**

Create `Package.swift` (Swift tools version 5.9, platforms `[.macOS(.v13), .iOS(.v15)]`, library target `TeaIosCore` and test target `TeaIosCoreTests`).
Write tests covering:
- `CompactTreeFormatterTests`:
  - `@3x` screen (`393x852 pt`) emits header `[1179x2556 rotation=0]` and scales bounds `3x` to physical pixels.
  - `TextField` with `placeholderValue: "Search"` and `value: "Search"` emits `hint="Search"` with NO bogus `text="Search"`; with `value: "hello"` emits `text="hello" hint="Search"`.
  - `Switch` with `value: "1"` emits `checked` and `value="1"`.
  - Multi-window output emits `[window type=system layer=...]` (SpringBoard alert) above `[window type=app ...]` in descending Z-order and applies `crossProcessWindowOffset`.
  - Directional `clipped=bottom` and `... off-screen below (2): "..."` folding match TEA `parseTree` syntax.
- `SelectorMatcherTests`:
  - Matches `text`, `label`, `element_type` (`Button`), `id`, `match_mode: "regex"` (case-insensitive + dot-matches-all).
  - `anchor_text` locates sibling `Switch` inside same `Cell` without leaking across sibling `Cell`s inside a `Table`/`ScrollView`.
  - Returns `closest` suggestions on miss and top-8 summary on ambiguity.
- `SafeAreaGeometryTests`:
  - Swipe starting at `y1 = 2480` on a `1179x2556` screen (`bottomInset = 102`) clamps `y1` into `2454` and emits non-nil `warning` naming both requested `(x1,2480)->(x2,y2)` and executed `(x1,2454)->(x2,y2)`.
  - Swipe already inside safe area returns `warning == nil` and unchanged coordinates.

- [ ] **Step 2: Run `swift test` to verify tests fail**

Run: `cd apps/ios-helper/Packages/TeaIosCore && swift test`
Expected: FAIL (missing source types/implementations).

- [ ] **Step 3: Implement `ProtocolModels.swift`, `CompactTreeFormatter.swift`, `SelectorMatcher.swift`, and `SafeAreaGeometry.swift`**

Implement the exact signatures in **Interfaces** cleanly in pure Swift (`Foundation` only).

- [ ] **Step 4: Run `swift test` and verify compact output parses cleanly in TEA's TypeScript `parseTree`**

Run: `cd apps/ios-helper/Packages/TeaIosCore && swift test`
Expected: All Swift unit tests PASS.

---

### Task 7: iOS Simulator XCTest Runner Target & Build Script (`apps/ios-helper/`)

**Files:**
- Create: `apps/ios-helper/Host/AppMain.swift`
- Create: `apps/ios-helper/Host/Info.plist`
- Create: `apps/ios-helper/Runner/Info.plist`
- Create: `apps/ios-helper/Runner/LoopbackHttpServer.swift`
- Create: `apps/ios-helper/Runner/XCTestDriver.swift`
- Create: `apps/ios-helper/Runner/TeaIosHelperUITests.swift`
- Create: `apps/ios-helper/TeaIosHelper.xcodeproj/project.pbxproj`
- Create: `apps/ios-helper/scripts/build-simulator.sh`

**Interfaces:**
- Consumes: `TeaIosCore` from Task 6.
- Produces: Unsigned iOS Simulator UI Testing Bundle (`TeaIosHelperUITests`) exposing loopback HTTP endpoints on `127.0.0.1:$TEA_HELPER_PORT` secured by `X-Tea-Token: $TEA_HELPER_TOKEN`:
  - `GET /ping` (unauthenticated): `{"ok":true,"service":"tea-ios-helper","tokenSet":bool,"width_pt":Double,"height_pt":Double,"scale":Double,"rotation":Int,"safe_area":{"top":Int,"bottom":Int,"left":Int,"right":Int}}`
  - `GET /tree[?system=1]` -> `text/plain` compact tree (via `CompactTreeFormatter`)
  - `POST /find_elements` -> `text/plain` matched lines
  - `POST /click_element`, `POST /long_press_element` -> `{"ok":true}` or `target_occluded` / `element_not_found` / `ambiguous_element`
  - `POST /click_screen` -> checks `expected_width`/`expected_height` (`screen_geometry_changed`), converts `px / scale -> pt`, dispatches tap/long-press
  - `POST /swipe` -> applies `SafeAreaGeometry.clampSwipe`, converts `px / scale -> pt`, dispatches drag gesture, returns `{"ok":true,"warning":"..."}` when clamped
  - `POST /text` -> DSH single-step append typing (`typeText`, rejects `append` if sent, never runs `Cmd+A + Delete` macro)
  - `POST /key` -> `home` (`XCUIDevice.shared.press(.home)`), `enter` (`\n`), `backspace` (`\u{8}` * count), internal `paste` (`Cmd+V`); rejects unknown/Android keys with `unsupported_key`
  - `GET /state` -> `{"ok":true,"now_epoch_ms":Int64,"keyboard_visible":Bool,"active_app":String?,"events":[...]}`
  - `POST /wait_transient` -> monitors SpringBoard notification banner and returns `kind: "notification"` or timeout
  - `POST /landing` -> clears token and exits runner loop cleanly

- [ ] **Step 1: Implement `LoopbackHttpServer.swift` using `Network.framework` (`NWListener`)**

Bind strictly to `127.0.0.1` on the configured port, parse HTTP/1.1 requests (method, path, query, headers, `Content-Length` body), enforce `X-Tea-Token` on all routes except `GET /ping` (401 `no_token_set` / `unauthorized`), and serialize responses with proper `Content-Type` (`application/json` or `text/plain`).

- [ ] **Step 2: Implement `XCTestDriver.swift` and `TeaIosHelperUITests.swift`**

- Resolve active foreground app bundle ID via `XCUIApplication(bundleIdentifier: "com.apple.springboard")`, capture snapshots with `maxDepth = 50` & deadline guard, merge active app + SpringBoard visible alerts/sheets/banners + keyboard window into `[IosWindowSnapshot]`, and read screen `scale` & safe area insets (from `UIScreen.main.scale` + standard/detected window safe area).
- Implement selector waiting (`timeout_ms`), occlusion check (`!element.isHittable` or covered by keyboard/higher window -> `target_occluded`), coordinate tap/swipe (`px -> pt`), DSH single-step `typeText`, keys (`home`/`enter`/`backspace`/`paste`), `/state`, `/wait_transient` (SpringBoard notification banner -> `kind: "notification"`), and `/landing`.
- In `TeaIosHelperUITests.testRunner()`, read `TEA_HELPER_PORT` and `TEA_HELPER_TOKEN` from environment, start `LoopbackHttpServer`, and pump `RunLoop` until `/landing` signals exit.

- [ ] **Step 3: Create minimal `Host/AppMain.swift`, `Info.plist` files, `TeaIosHelper.xcodeproj`, and `scripts/build-simulator.sh`**

Wire `TeaIosHelperHost` (minimal UIKit entry), `TeaIosHelperUITests` (depending on local Swift package `Packages/TeaIosCore` and targeting `TeaIosHelperHost`), with `CODE_SIGNING_ALLOWED = NO` for simulator builds. Write `scripts/build-simulator.sh` to run `xcodebuild build-for-testing -sdk iphonesimulator` into a configurable cache directory (`~/.TEA/ios-helper/<version>-<arch>-<xcode>/`).

- [ ] **Step 4: Verify compilation via `xcodebuild build-for-testing` (compile only — do NOT boot/run any simulator)**

Run: `xcodebuild build-for-testing -project apps/ios-helper/TeaIosHelper.xcodeproj -scheme TeaIosHelperUITests -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO`
Expected: `** TEST BUILD SUCCEEDED **` with zero Swift compiler errors.

---

### Task 8: Host-Side `IosSimulatorProvider` & Unit Tests (`mcp_server/src/device/ios-simulator.ts`)

**Files:**
- Create: `mcp_server/src/device/ios-simulator.ts`
- Modify: `mcp_server/src/session.ts` (wire `"ios"` branch in default `providerFactory` to `new IosSimulatorProvider()`)
- Test: `mcp_server/test/ios-simulator.test.ts`

**Interfaces:**
- Consumes: `DeviceProvider`, `TargetPlatform`, `PlatformCapabilities`, `WatchdogReport` (Task 1); `AppInfo` (Task 3); `apps/ios-helper` HTTP contract (Tasks 6–7).
- Produces:
  - `export class IosSimulatorProvider implements DeviceProvider` with injectable `IosSimDeps` (`execFile`, `spawn`, `fetch`, `readDir`, `readFile`, `stat`, `allocatePort`) for deterministic unit testing without booting a simulator.
  - Pure exported helpers: `parseBootedSimulators`, `parseSimctlAppsPlistJson`, `parseJpegDimensions`, `clampIosSwipeToSafeArea`, `parseIpsDiagnosticReport`.

- [ ] **Step 1: Write failing Vitest tests in `mcp_server/test/ios-simulator.test.ts`**

Cover all behaviors and Review Focus items:
- `parseBootedSimulators` / `prepare()`: 0 booted throws clear error (does not boot); 1 booted auto-selects; 2+ booted without `device` throws listing UDIDs; explicit `device` UDID selects exact simulator.
- `apps()`: parses `simctl listapps` JSON into `{ appId, name }` (excludes `System` when `includeSystemApps=false`, never populates `entries`).
- `launch()`: calls `simctl launch <udid> <appId>`; throws `[invalid_argument]` when `entry` is supplied.
- `stop()` & `openUrl()`: invoke `simctl terminate` and `simctl openurl` (rejects invalid URI).
- `shot()`: executes `simctl io <udid> screenshot --type=jpeg -` and parses JPEG SOF0/SOF2 physical `width`/`height` into `Frame`.
- `paste()`: pipes UTF-8 CJK text into `simctl pbcopy <udid>` then sends `POST /key { key: "paste" }` to `ios-helper`.
- `pressKey()`: forwards `home`/`enter`/`backspace`; throws `[unsupported_key]` for `back`/`recents`/`notifications`.
- `perform("swipe", ...)`: clamps endpoints exceeding top/bottom safe areas and returns JSON with explicit `warning` naming both requested and executed pixel coordinates; leaves in-bounds swipes unchanged with no warning.
- `pollCrashes()` & `pollSystemEvents()`: parses real-format `.ips` JSON fixtures — normal crash goes to `CrashReport`, Watchdog `0x8badf00d` goes to `WatchdogReport` (`watchdogs`), respects `sinceEpochMs` watermark and tracked `bundleId`s.
- End-to-end kernel integration test using `SessionManager(() => mockIosProvider)`: verifies `tea.getCapabilities()` reports `platform: "ios"`, `tea.inputText({ value: "hi", append: true })` fails `[invalid_argument]`, `tea.pressKey("back")` fails `[unsupported_key]`, `tea.swipe(...)` propagates safe-area `warning` into `ActionResult.warning` and `timeline:`, and `tea_get_api_reference({ platform: "android" })` during an iOS session returns iOS docs + mismatch reminder.

- [ ] **Step 2: Run Vitest to verify tests fail**

Run: `npm --workspace mcp_server test -- test/ios-simulator.test.ts`
Expected: FAIL because `mcp_server/src/device/ios-simulator.ts` does not exist yet.

- [ ] **Step 3: Implement `mcp_server/src/device/ios-simulator.ts` and register it in `mcp_server/src/session.ts`**

- Implement `IosSimulatorProvider` with `IosSimDeps` dependency injection, helper build cache resolution (`~/.TEA/ios-helper/<version>-<arch>-<xcode>/`), `xcodebuild test-without-building` lifecycle + `/ping` readiness polling + `dispose()` cleanup, `xcrun simctl` wrappers, `clampIosSwipeToSafeArea`, `.ips` parser (both crash & `0x8badf00d` watchdog), and `capabilities()` returning `{ platform: "ios", supportedKeys: ["home", "enter", "backspace"], supportsAppEntry: false, supportsInputAppend: false, transientKinds: ["notification"], treeExtraFields: ["hittable", "value"] }`.
- Wire `case "ios": return new IosSimulatorProvider();` inside `SessionManager`'s default `providerFactory` while keeping `PlatformSchema = z.enum(["android"])` unchanged.

- [ ] **Step 4: Run Vitest suite to verify Task 8 passes**

Run: `npm --workspace mcp_server test`
Expected: All Vitest tests including `test/ios-simulator.test.ts` PASS.

---

### Task 9: Final Full-Stack Verification (No Live Simulator Run)

**Files:**
- Verify all touched files across `mcp_server/`, `apps/android-helper/`, `apps/ios-helper/`, `skills/`, `docs/development/`, `tests/`.

- [ ] **Step 1: Run complete automated build & test matrix**

Run:
1. `npm run build`
2. `npm test`
3. `python3 -m unittest discover -s tests -p "test_*.py" -v`
4. `cd apps/android-helper && ./gradlew testDebugUnitTest assembleDebug`
5. `cd apps/ios-helper/Packages/TeaIosCore && swift test`
6. `xcodebuild build-for-testing -project apps/ios-helper/TeaIosHelper.xcodeproj -scheme TeaIosHelperUITests -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO`

Expected: All 6 commands exit 0 with 100% test pass and zero compile errors.

- [ ] **Step 2: Verify MCP `tools/list` schema readback and repo-wide contract cleanliness**

Run:
1. Node check invoking `tools/list` on `mcp_server/dist/main.js` confirming:
   - `preflight` `platform` enum is strictly `["android"]` (iOS code present, gate not opened yet);
   - `tea_get_api_reference` exposes optional `platform` parameter;
   - All 5 tool descriptions remain platform-neutral.
2. `rg -n "matchContentDesc|matchClass|contentDesc|content-desc|\bannouncement\b" mcp_server/src apps/android-helper/app/src apps/ios-helper skills docs/development`
3. `git status --short` (read-only) to confirm clean scope and zero stray files.

Expected: Zero stale contract leftovers; `PlatformSchema` safely gated to `["android"]`; Android build & tests 100% green; iOS Helper + `IosSimulatorProvider` compiled and unit-tested cleanly without booting a simulator.
