import type { TargetPlatform } from "./device/types.js";
import type { TeaServer } from "./server.js";

/**
 * Compact top-level instructions returned during MCP initialization.
 * Strictly capped at <= 600 characters and kept platform-neutral.
 */
export const SERVER_INSTRUCTIONS =
  "Mobile UI testing server with 5 tools. " +
  "Call `tea_get_api_reference({ platform })` (or `{}` with an active session) before your first `tea_run_code` program for `tea.*` signatures, return types, and runtime rules. " +
  "Query local archives via `tea.map.*` first, confirm the test plan with the user, then call `preflight` to bind a device and create `runs/<id>/` (`trace.jsonl`, `shots/`, `trees/`, `logs/`). " +
  "Run persistent async TS/JS in `tea_run_code` with `tea.*`, `parseTree`, `setTimeout`, and `inspect(...)`. " +
  "Use `tea_reset` to reset REPL and `landing` to close the session.";

function buildCoreSection(visionConfigured: boolean): string {
  const observationCalls = visionConfigured
    ? "(`uiTree`, `findElements`, `waitTransient`, `screenshot`, `fastFindByImage`, `map.*`)"
    : "(`uiTree`, `findElements`, `waitTransient`, `screenshot`, `map.*`)";
  const clickTargetTail = visionConfigured
    ? "\n    | FastFindResult,"
    : ",";
  return `# TEA Runtime API Reference

## Runtime Invariants
1. **Single-route execution, zero implicit fallback**: Selector actions, coordinate/located clicks, text input (\`inputText\`), clipboard paste (\`paste\`), key presses (\`pressKey\`), swipe gestures (\`swipe\`), and screenshots each stay on one explicit mechanism without implicit cross-channel fallback or hidden multi-step macros; call \`tea.paste(text)\` or \`tea.pressKey(...)\` explicitly when needed (see platform \`inputText\` rules below).
2. **Pure observations, no auto-retry, no rollback**: Observation calls ${observationCalls} and local \`parseTree(...)\` never mutate UI state and never poll device events. All \`tea.*\` methods are async and never auto-retry. Earlier device actions are **not** rolled back on mid-script error or timeout; inspect current state before retrying.
3. **Dispatched != Completed (wait >= 200ms before \`uiTree()\`)**: Actions (\`openApp\`, \`openUrl\`, \`closeApp\`, \`click\`, \`inputText\`, \`paste\`, \`swipe\`, \`pressKey\`) return \`{ dispatched: true, detail?, warning? }\` before UI updates and transition animations finish. Wait at least \`200ms\` (\`await new Promise((r) => setTimeout(r, 200))\`) after any action before calling \`uiTree()\` so you do not capture stale or mid-transition frames; if the tree still shows a heavily \`clipped\` root or full-page \`off-screen\`, wait briefly and re-read. Each \`tea_run_code\` call returns \`status\` (plus \`error\` on failure), a chronological \`timeline:\` merging device calls, \`inspect\` output, and device events, and a trailing \`<system-reminder>\` only on critical runtime events (see platform notes below), \`uiTree()\` throttling, or REPL reset.
4. **Maximize safe multi-step execution & disciplined waits**: Inside a single \`tea_run_code\` call, batch as many consecutive actions, local branches, and observations as current information safely permits—return to the model only on unknown branches, unexpected state, errors, or confirmation gates. Selector actions (\`tea.click(selector)\` and \`tea.inputText({ value, ...selector })\`) already auto-wait on-device (default \`1500ms\`, extendable up to \`2500ms\` via \`timeoutMs\`; \`inputText\` also waits for editable input focus both with and without a selector), and \`openApp\` / \`openUrl\` / \`swipe\` wait for dispatch completion. \`uiTree()\` reads the full hierarchy from the device and is expensive. Consecutive \`uiTree()\` calls are spaced at least 500ms apart, measured from the previous call's return; an earlier call waits automatically before reading, \`timeline:\` labels the throttle delay, and a \`<system-reminder>\` notes the throttle event. Avoid tight-polling \`uiTree()\`: after an action, wait \`>= 200ms\` then read the tree once to confirm the result; to wait for asynchronous loading, prefer selector actions with built-in waiting (\`timeoutMs\`) or \`waitTransient(...)\` (returns \`{ matched, timedOut, ... }\` without throwing on timeout so scripts can branch cleanly), and use a small bounded \`uiTree()\` recheck (e.g. <= 4 calls, relying on the 500ms auto-spacing) only for read-only display readiness. App windows, dialogs, permission prompts, the on-screen keyboard, and focused system panels are always included; pass \`{ includeSystemUi: true }\` only when you also need unfocused system bars/overlays (such as the status bar or navigation bar).

## Worker Globals & Output (\`tea_run_code\`)
- Top-level TS types are erased and top-level \`const\` / \`let\` / \`function\` / \`class\` bindings persist across calls (safe to re-declare; variables assigned before a mid-script error remain preserved). \`eval\`, \`new Function\`, \`import\`, \`export\`, \`enum\`, \`namespace\`, and top-level \`return\` are rejected. \`setTimeout\` / \`clearTimeout\` are available for bounded pauses when genuinely needed (active timers are cleared when a run ends).
- Observation methods (\`uiTree\`, \`findElements\`, \`screenshot\`, ...) return results to the program only. Call \`inspect(...values)\` to display selected values; each call appears in \`timeline:\` at the moment it runs. \`inspect\` dispatches by runtime value type: \`string\` displays as-is (e.g. \`inspect(snap.tree)\` prints the compact tree directly); \`ScreenshotHandle\` objects (passed directly or nested in arrays, objects, Maps, or Sets) attach inline as images (handles work across turns in the same session) — passing \`shot.savedPath\` prints only a plain path string and does **not** attach an image; other JS values display as formatted data. Both \`uiTree()\` and \`screenshot()\` automatically save to \`runs/<id>/trees/\` and \`runs/<id>/shots/\` and log their paths in \`timeline:\` (zero pixel context cost for screenshots until inspected), so do not redundantly pass \`.savedPath\` to \`inspect\`. Use \`inspect(snap.tree)\` when you want to read the hierarchy, or \`parseTree(snap)\` when extracting specific fields. \`console.*\` output is shown the same way as text passed to \`inspect\`.
- Synchronous \`parseTree(treeOrResult)\` parses a compact tree string or \`{ tree }\` into structured nested nodes (**\`.parent\`/\`.children\`/\`.depth\` preserved**, \`.parent\` non-enumerable): exposes \`.width\`, \`.height\`, \`.rotation\`, \`.windows\` (\`{ type, layer, bounds, focused }\`), \`.roots\`, node \`.bounds\` (\`.left/.top/.right/.bottom/.width/.height\` and tuple \`.center: [x, y]\` ready for \`tea.click(node.bounds.center)\`), \`.visible\`, \`.clipped\`, \`.clippedEdges\`, common booleans (\`.disabled\`, \`.checked\`, \`.focused\`, \`.selected\`, \`.password\`), common metadata (\`.tag\`, \`.appId\`, \`.label\`, \`.text\`, \`.id\`, \`.hint\`), and \`.find(pred)\` / \`.filter(pred)\` (plus platform-specific node fields documented below).

## UI Tree Annotations & Windows
- \`uiTree()\` lines begin with \`[WxH rotation=R]\` in physical pixels (1:1 with \`screenshot()\` dimensions; \`R\` is clockwise rotation in degrees: \`0\` / \`90\` / \`180\` / \`270\`). Partially cropped controls carry directional \`clipped=bottom\` (or \`clipped=bottom,right\`, etc.); fully off-screen siblings fold directionally as \`... off-screen below (N): "..."\` / \`... off-screen right (N): "..."\`. Compact trees omit \`scrollable\` attributes on all nodes; test with \`tea.swipe(...)\` when content is clipped or extends past the viewport.
- When multiple windows exist, \`uiTree()\` emits \`[window type=<app|ime|system|...> layer=N bounds=[x1,y1][x2,y2] focused]\` headers in descending Z-order.
- Pass \`snap.tree\` directly to \`inspect(snap.tree)\` when reading the full hierarchy, or use \`parseTree(snap)\` when extracting specific fields (avoid text-only filters that strip unlabeled interactive icons). Every \`uiTree()\` snapshot is also saved to the file path logged in \`timeline:\`.

## Core \`tea.*\` Signatures (All \`tea.*\` methods are async)
\`\`\`ts
// Shared return types
type ActionResult = { dispatched: true; detail?: string; warning?: string };
type ScreenshotHandle = {
  page: string | null; width: number; height: number; format: string; savedPath: string;
};

// Introspection (works before preflight without an active device session)
tea.getCapabilities(): Promise<{
  platform: string | null; activeSession: boolean; currentPage: string | null;
  runDir: string | null; visionConfigured: boolean; supportedKeys: string[];
  supportsAppEntry: boolean; supportsInputAppend: boolean; methods: string[];
}>

// Applications & Navigation (common methods; see platform section for listApps/openApp)
tea.openUrl(url: string | { url: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.closeApp(appId: string | { appId: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle

// Observation (pure reads; see platform section for waitTransient)
tea.uiTree(opts?: { includeSystemUi?: boolean }): Promise<{ page: string | null; tree: string; savedPath: string }> // saved to runs/<id>/trees/; spaced >= 500ms apart (auto-delayed)
tea.findElements(selector: Selector & { includeSystemUi?: boolean; limit?: number }): Promise<{
  page: string | null; matches: string; count: number;
}> // returns { page, matches: "", count: 0 } when 0 elements match without throwing element_not_found (still throws invalid_selector or element_index_out_of_range)
tea.screenshot(): Promise<ScreenshotHandle> // saved to runs/<id>/shots/ (path auto-logged in timeline); pass the handle itself to inspect(shot) to attach the image, never shot.savedPath

// Actions (see platform section for inputText and pressKey; wait >= 200ms after any action before uiTree())
tea.click(
  target:
    | (Selector & { includeSystemUi?: boolean; longPress?: boolean; timeoutMs?: number })
    | [x: number, y: number]
    | { x: number; y: number; unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number }${clickTargetTail}
  coordOpts?: { unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.paste(textOrOpts: string | { text: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.swipe(
  opts:
    | {
        direction: "up" | "down" | "left" | "right"; // finger movement direction ("up" reveals content below)
        within?: Selector | { left: number; top: number; right: number; bottom: number; unit?: "px" | "percent" };
        distance?: number;   // 10..90 (% of container span, default 50)
        durationMs?: number; // 50..5000 (default adaptive anti-fling: 350/550/800/900ms)
        includeSystemUi?: boolean;
      }
    | {
        from: [number, number];
        to: [number, number];
        unit?: "px" | "percent"; // default "px" ("percent" is 0..100)
        durationMs?: number;     // 50..5000 (default adaptive anti-fling)
      },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle

// App Map Queries (work before preflight; silent in timeline unless passed to inspect(res.report))
tea.map.overview(opts?: { workspaceRoot?: string; project?: string; root?: string; maxDepth?: number; includeAudit?: boolean }): Promise<{ initialized: boolean; multiple?: boolean; projects?: Array<{ project: string; project_dir: string; app_id?: string }>; report: string; project?: string; project_dir?: string; page_count?: number; feature_count?: number; note_count?: number; audit_errors?: number; audit_warnings?: number }>
// map.inspect requires at least one of node | query | route | kind (\`node\` excludes query/route/kind; \`route\` excludes kind)
tea.map.inspect(opts: { workspaceRoot?: string; project?: string; node?: string; query?: string; route?: "page" | "layout" | "branch" | "modal" | "external"; kind?: "panel" | "section" | "overlay"; depth?: number; direction?: "in" | "out" | "both"; edgeTypes?: Array<"parent" | "nav" | "lateral" | "back" | "feature" | "note" | "embed" | "index">; limit?: number }): Promise<{ project: string; app_id?: string; report: string }>
tea.map.route(opts: { workspaceRoot?: string; project?: string; from: string; to: string; maxHops?: number; alternatives?: number; exclude?: string[] }): Promise<{ project: string; found?: boolean; already_at?: boolean; routes?: unknown[]; report: string }>
\`\`\`

### Selector Rules
- \`Selector\`: \`matchText\`, \`matchLabel\`, \`matchType\`, \`matchId\`, \`anchorText\` (pairs with another \`match*\` field to scope repeated rows/buttons without guessing \`matchIndex\`), \`matchIndex\` (0-based), \`matchMode?: "contains" | "exact" | "regex"\` (default \`"contains"\`).
- Portable regex subset (\`matchMode: "regex"\`): literals, \`[]\`, \`()\`, \`|\`, quantifiers, \`^\`/\`$\`, ASCII \`\\d\`/\`\\w\`/\`\\s\`; lookarounds, backreferences, nested classes, \`&&\`, and possessive quantifiers are rejected.
`;
}

const ANDROID_PLATFORM_SECTION = `
## Platform Specification: Android (\`platform: "android"\`)
- **Identifiers & \`page\` format**: \`appId\` is the **Android package name** (e.g. \`"com.example.app"\`). \`matchType\` matches the Android widget class name (e.g. \`"android.widget.Button"\` or \`"Button"\`). \`page\` reports expanded \`pkg/FullActivity\` (e.g. \`"com.example.app/com.example.app.MainActivity"\`), and Activity transitions emit shortened \`page_changed\` events in \`timeline:\`.
- **Android \`parseTree\` extra node fields**: In addition to common node fields, Android nodes expose \`.clickable\` (boolean), \`.longClickable\` (boolean), \`.checkable\` (boolean), \`.focusable\` (boolean), and \`.inputType\` (optional number).
- **Android \`inputText\` semantics**: Writes directly via Android accessibility \`ACTION_SET_TEXT\` (\`value: ""\` clears atomically; \`append?: boolean\` appends when \`true\` instead of replacing). Fails explicitly with \`set_text_rejected\` or \`not_editable\` without falling back to clipboard or host keys; focus the field and call \`tea.paste(text)\` when needed.
- **Android Diagnostics & Manual Input**: App Crash and ANR events automatically write \`crash-*.log\` / \`anr-*.log\` under \`runs/<id>/logs/\`, appear in \`timeline:\`, and emit a trailing \`<system-reminder>\`. Manual physical user interactions on the Android device (\`user_interaction\`) are passively collected during the session, recorded in \`timeline:\`, and emit a trailing \`<system-reminder>\` on the next \`tea_run_code\` return so you can re-verify potentially changed screen or app state.

\`\`\`ts
// Android-specific tea.* signatures
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{
  total: number; matched: number; query?: string;
  apps: Array<{ appId: string; name: string | null; entries?: string[] }>;
}>
tea.openApp(appIdOrOpts: string | { appId: string; entry?: string }, opts?: { entry?: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.inputText(opts: { value: string; includeSystemUi?: boolean; append?: boolean; timeoutMs?: number } & Partial<Selector>): Promise<ActionResult> // selector optional (omit to target focused field; timeoutMs waits for editable focus); wait >= 200ms before uiTree() so UI updates settle
tea.pressKey(
  key: "home" | "enter" | "backspace" | "back" | "recents" | "notifications" | { key: "home" | "enter" | "backspace" | "back" | "recents" | "notifications"; count?: number },
  opts?: { count?: number },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.waitTransient(opts: {
  matchText: string;
  matchMode?: "contains" | "exact" | "regex"; // default "contains"
  timeoutMs?: number; // 100..5000, default 3000
}): Promise<
  | { matched: true; timedOut: false; kind: "toast" | "notification"; text: string; elapsedMs: number }
  | { matched: false; timedOut: true; elapsedMs: number }
> // waits for system toast or notification events
\`\`\`
`;

const IOS_PLATFORM_SECTION = `
## Platform Specification: iOS Simulator (\`platform: "ios"\`)
- **Identifiers & \`page\` format**: \`appId\` is the **iOS bundle ID** (bundle identifier, e.g. \`"com.example.App"\`). \`matchType\` matches the iOS element role/type name (e.g. \`"Button"\`, \`"TextField"\`, \`"StaticText"\`). \`page\` reports the foreground \`bundleId\` (e.g. \`"com.apple.Preferences"\`); in-app screen transitions do not emit synthetic \`page_changed\` events.
- **Unified physical pixels**: All coordinates, \`parseTree\` \`.bounds\`, \`screenshot()\` dimensions, \`fastFindByImage\` outputs, and \`click\` / \`swipe\` pixel coordinates use physical pixels (\`px\`), 1:1 with screenshots.
- **iOS \`parseTree\` extra fields & \`SpringBoard\` window merge**: In addition to common node fields, iOS nodes expose \`.hittable\` (\`true\` when directly hittable; omitted otherwise) and \`.value\` (raw control value string such as switch/slider state). \`uiTree()\` merges the active app hierarchy with \`SpringBoard\` system windows (alerts, permission prompts, notification banners) and the on-screen keyboard in descending Z-order.
- **iOS \`inputText\` single-step append semantics**: \`tea.inputText\` performs **single-step append** typing directly into the target or focused field — there is **no \`append\` option** (passing \`append\` fails with \`invalid_argument\`) and **no hidden auto-clear macro**. To clear existing text, tap a clear button or call \`tea.pressKey("backspace", { count })\`. For **Chinese / CJK / non-ASCII or long text**, focus the field and call \`tea.paste(text)\` explicitly instead of \`inputText\`.
- **iOS \`pressKey\` & \`openApp\` bounds**: Only \`"home"\`, \`"enter"\`, and \`"backspace"\` are supported; passing any unsupported key fails with \`unsupported_key\` (use on-screen controls or edge swipes to navigate back). \`openApp\` accepts \`appId\` only (passing \`entry\` fails with \`invalid_argument\`), and \`listApps\` omits launch-entry arrays.
- **iOS \`waitTransient\`**: Monitors system notification banners only (\`kind: "notification"\`). Custom in-app toast views are ignored by \`waitTransient\`; inspect them via \`uiTree()\` / \`findElements()\`.
- **iOS \`swipe\` safe-area clamping**: \`swipe\` clamps endpoints away from the top status bar / Dynamic Island and bottom Home Indicator safe areas to prevent triggering OS system gestures. When coordinates are clamped, \`swipe\` executes the safe coordinates and returns \`ActionResult.warning\` (also shown in \`timeline:\`) listing both requested and executed pixel coordinates.
- **iOS Diagnostics**: \`.ips\` Crash reports and Watchdog terminations (\`0x8badf00d\`) write \`crash-*.log\` / \`watchdog-*.log\` under \`runs/<id>/logs/\`, appear in \`timeline:\`, and emit a trailing \`<system-reminder>\`.

\`\`\`ts
// iOS Simulator-specific tea.* signatures
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{
  total: number; matched: number; query?: string;
  apps: Array<{ appId: string; name: string | null }>;
}>
tea.openApp(appIdOrOpts: string | { appId: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.inputText(opts: { value: string; includeSystemUi?: boolean; timeoutMs?: number } & Partial<Selector>): Promise<ActionResult> // selector optional (omit to target focused field; timeoutMs waits for editable focus); wait >= 200ms before uiTree() so UI updates settle
tea.pressKey(
  key: "home" | "enter" | "backspace" | { key: "home" | "enter" | "backspace"; count?: number },
  opts?: { count?: number },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.waitTransient(opts: {
  matchText: string;
  matchMode?: "contains" | "exact" | "regex"; // default "contains"
  timeoutMs?: number; // 100..5000, default 3000
}): Promise<
  | { matched: true; timedOut: false; kind: "notification"; text: string; elapsedMs: number }
  | { matched: false; timedOut: true; elapsedMs: number }
> // monitors system notification banners only
\`\`\`
`;

const PLATFORM_GUIDANCE: Record<TargetPlatform, string> = {
  android: ANDROID_PLATFORM_SECTION,
  ios: IOS_PLATFORM_SECTION,
};

const VISION_CONFIGURED_GUIDANCE = `
## Sub-Second Visual Localization (\`tea.fastFindByImage\`)
- **Latency anchor**: Calling \`tea.fastFindByImage(...)\` inside \`tea_run_code\` takes **<1s** with **zero raw-image context cost**; returning a screenshot via \`inspect(shot)\` and waiting for a full main-model turn takes **20–60s**.
- **4 high-value scenarios (use proactively)**:
  1. **Missing-tree / custom-drawn precise clicks** (video controls, canvas/map/chart buttons, floating icons): replace eyeball pixel estimation from a downscaled screenshot with exact pixel \`center\` + \`box\` consumed directly by \`tea.click(found)\`.
  2. **Disambiguating duplicate or unlabeled icons** in the UI tree: pass a concise visual + positional English description (e.g. \`"three-dot menu icon at top-right of the video player"\`).
  3. **Transient timing windows & in-script multi-step continuation**: when controls auto-hide in 2–3s (player HUD, hover overlays) or when chaining tap -> locate -> tap inside one \`tea_run_code\` call without breaking back to the main model.
  4. **Bounded visual polling / existence checks**: poll \`screenshot()\` + \`fastFindByImage(...)\` inside a bounded JS loop (e.g. waiting for a visual-only badge/spinner/control) without flooding context with screenshots.
- **3 anti-misuse boundaries (do NOT use)**:
  1. The UI tree already has a clear, unique, stable selector -> use \`tea.click(selector)\` / \`parseTree(...)\` directly.
  2. You need to understand a full page layout, read dense text/numbers, judge design quality, or pick archive reference shots -> use \`inspect(shot)\`.
  3. \`fastFindByImage\` returns \`present: false\` or \`refused: true\` -> do **not** blind-retry the same wording; immediately pass the same \`shot\` to \`inspect(shot)\` for main-model takeover.
\`\`\`ts
// Shorthand (single target)
tea.fastFindByImage(
  shot: ScreenshotHandle,
  target: string, // concise literal positive English description
  opts?: { minPresenceProbability?: number }, // 0.01..1.0, default 0.75
): Promise<FastFindResult>

// Object form (single target or 1..8 named targets located in parallel on the same shot)
tea.fastFindByImage(opts: {
  shot: ScreenshotHandle;
  target: string;
  minPresenceProbability?: number;
}): Promise<FastFindResult>

tea.fastFindByImage(opts: {
  shot: ScreenshotHandle;
  targets: Record<string, string>; // 1..8 named targets
  minPresenceProbability?: number;
}): Promise<Record<string, FastFindResult>>

type FastFindResult =
  | {
      ok: true; kind: "locate"; present: boolean; presenceProbability: number;
      confidence?: number;
      box?: { left: number; top: number; right: number; bottom: number }; // device px
      center?: { x: number; y: number }; // device px; omitted when present=false
      expectedWidth?: number; expectedHeight?: number; description?: string;
    }
  | { ok: false; kind: "locate"; refused: true; error: string };
\`\`\`
`;

const VISION_UNCONFIGURED_GUIDANCE = `
## Visual Localization (\`tea.fastFindByImage\` Not Configured)
- \`tea.fastFindByImage(...)\` is NOT configured in this environment and fails with \`vision_not_configured\`; do not call it. Use \`uiTree()\`, \`findElements()\`, \`inspect(await tea.screenshot())\`, and coordinate \`tea.click([x, y])\` / \`tea.swipe(...)\` instead.
`;

function buildOrchestrationPatterns(visionConfigured: boolean): string {
  const visualBlock = visionConfigured
    ? `

// 3. Visual locate + same-shot handoff (screenshot() is read-only and preserves snap)
const shot = await tea.screenshot();
const loc = await tea.fastFindByImage(shot, "<concise English visual description>");
if (loc.ok && loc.present) {
  await tea.click(loc);
  await settle();
  snap = await tea.uiTree();
} else {
  inspect("visual-handoff", shot, loc); // attach original shot on miss; do not blind-retry
}`
    : "";
  return `
## Idiomatic Orchestration Patterns (\`tea_run_code\`)
Illustrative skeletons—adapt freely while keeping single-route observation, \`>= 200ms\` post-action settle, \`snap\` reuse, bounded loops, and early handoff on unexpected states:
\`\`\`ts
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

// 1. State cursor reuse + baseline diff + early handoff (pass snap in/out of helpers too)
let snap = prevSnap ?? (await tea.uiTree());
const before = parseTree(snap).find((n) => n.id === "<state-id>")?.text ?? null;
await tea.click({ matchText: "<action>" });
await settle();
snap = await tea.uiTree();
const after = parseTree(snap).find((n) => n.id === "<state-id>")?.text ?? null;
inspect({ passed: before !== after, before, after, page: snap.page });
if (after !== "<expected>") inspect("handoff", snap.page, snap.tree);

// 2A. Bounded scroll search with visible-text boundary fingerprint
let prevSig = "";
for (let i = 0; i < 8; i += 1) {
  const tree = parseTree(snap);
  if (tree.find((n) => n.visible && n.text?.includes("<target>"))) break;
  const sig = tree.filter((n) => n.visible && n.text).map((n) => n.text).join("|");
  if (sig === prevSig) break;
  prevSig = sig;
  await tea.swipe({ direction: "up", distance: 55 });
  await settle();
  snap = await tea.uiTree();
}

// 2B. Bounded read-only readiness recheck (only when no selector/waitTransient applies; relies on 500ms uiTree spacing)
for (let i = 0; i < 4; i += 1) {
  snap = await tea.uiTree();
  if (parseTree(snap).find((n) => n.visible && n.text?.includes("<ready>"))) break;
}${visualBlock}
\`\`\`
`;
}

function buildRecoveryGuidance(visionConfigured: boolean): string {
  const notFoundTail = visionConfigured
    ? "or locate visually via `tea.screenshot()` + `tea.fastFindByImage(...)`"
    : "or inspect via `inspect(await tea.screenshot())` and tap coordinates with `tea.click([x, y])`";
  const ambiguousTail = visionConfigured
    ? "or disambiguate visually via `tea.fastFindByImage(...)`"
    : "or inspect via `inspect(await tea.screenshot())` and tap coordinates with `tea.click([x, y])`";
  const visionTargetRow = visionConfigured
    ? "\n| `vision_target_not_found` | Visual target absent, refused, or below threshold; pass the same `shot` to `inspect(shot)` to verify visually or switch to tree selectors. |"
    : "";
  return `
## Error-Code Recovery Quick Table
| Code | Meaning & Next Step |
|---|---|
| \`session_missing\` | Call \`preflight\` first to bind a device and create a run directory. |
| \`element_not_found\` | Selector missed in current hierarchy; inspect \`uiTree()\`, try \`tea.swipe({ direction: "up" })\` if content may lie off-screen, pass \`includeSystemUi: true\` only for unfocused system bars/overlays (such as status or navigation bars), ${notFoundTail}. |
| \`ambiguous_element\` | Multiple elements matched; narrow with \`anchorText\`, \`matchId\`, \`matchLabel\`, \`matchType\`, or \`matchMode: "exact"\`, pick \`matchIndex\` after \`uiTree()\`/\`findElements()\`, ${ambiguousTail}. |
| \`target_occluded\` | Obscured by a higher window or on-screen keyboard; read \`uiTree()\` or \`inspect(await tea.screenshot())\`, dismiss the blocker first, then retry. |
| \`no_focus\` | No editable control focused; pass a target selector to \`inputText\` or click the field first. |
| \`set_text_rejected\` / \`not_editable\` | Control rejected or cannot accept direct text entry; focus it and call \`tea.paste(text)\` instead. |
| \`clipboard_failed\` | Could not stage clipboard text; verify session and retry \`tea.paste(text)\` or use \`tea.inputText\` on supported fields. |
| \`key_failed\` | Device rejected key event; inspect \`uiTree()\` before retrying. |
| \`unsupported_key\` | Requested key is not supported on the active platform; check \`supportedKeys\` from \`tea.getCapabilities()\` and use a supported key or on-screen controls. |
| \`display_metrics_unavailable\` | Display dimensions unavailable; verify the screen is unlocked/active and re-run \`preflight\`. |${visionTargetRow}
| \`vision_not_configured\` | \`tea.fastFindByImage()\` unavailable; use \`uiTree()\` or \`inspect(await tea.screenshot())\`. |
| \`screen_geometry_changed\` | Display size/orientation changed since observation; re-read \`uiTree()\` or take a fresh \`tea.screenshot()\` before coordinate/located taps. |
| \`invalid_selector\` | Check \`matchMode: "regex"\` portable subset or pair \`anchorText\` with a \`match*\` attribute. |
| \`device_unreachable\` | Device transport disconnected; verify connection and re-run \`preflight\`. |
`;
}

function buildMismatchNotice(
  requestedPlatform: TargetPlatform,
  activePlatform: TargetPlatform,
): string {
  return (
    `> **Platform Mismatch Notice:** Requested \`platform: "${requestedPlatform}"\`, ` +
    `but an active \`"${activePlatform}"\` session is currently open. ` +
    `Ignoring \`"${requestedPlatform}"\` and returning the \`"${activePlatform}"\` runtime API reference for the active session.\n\n`
  );
}

export function buildApiReference(
  server: TeaServer,
  platform: TargetPlatform,
  opts?: { requestedPlatform?: TargetPlatform },
): string {
  const visionConfigured = server.hasJevService();
  const mismatchNotice =
    opts?.requestedPlatform && opts.requestedPlatform !== platform
      ? buildMismatchNotice(opts.requestedPlatform, platform)
      : "";
  const corePart = buildCoreSection(visionConfigured);
  const platformPart = PLATFORM_GUIDANCE[platform];
  const visionPart = visionConfigured
    ? VISION_CONFIGURED_GUIDANCE
    : VISION_UNCONFIGURED_GUIDANCE;
  const patternsPart = buildOrchestrationPatterns(visionConfigured);
  const recoveryPart = buildRecoveryGuidance(visionConfigured);
  return `${mismatchNotice}${corePart}${platformPart}${visionPart}${patternsPart}${recoveryPart}`.trim();
}
