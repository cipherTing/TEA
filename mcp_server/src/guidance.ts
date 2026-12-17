import { isIosPlatform, type TargetPlatform } from "./device/types.js";
import { listReferenceRecoveryEntries } from "./failure.js";
import type { TeaServer } from "./server.js";

/**
 * Compact top-level instructions returned during MCP initialization.
 * Strictly capped at <= 600 characters and kept platform-neutral.
 */
export const SERVER_INSTRUCTIONS =
  "Mobile UI testing server with 5 tools. " +
  "Query local archives via `tea.map.*` in `tea_run_code`, align scope and boundaries with the user, then call `preflight` to bind a device and create `runs/<id>/` (`trace.jsonl`, `shots/`, `trees/`, `logs/`). " +
  "Call `tea_get_api_reference({})` after `preflight` (or `{ platform }` when known; re-call on platform switch) before device-driving `tea_run_code`. " +
  "Run persistent async TS/JS in `tea_run_code` with `tea.*`, `parseTree`, `setTimeout`, and `inspect(...)`. " +
  "Use `tea_reset` to reset REPL and `landing` to close.";

function buildCoreSection(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const fgField = isIos ? "app" : "page";
  const currentFgField = isIos ? "currentApp" : "currentPage";
  const observationCalls = visionConfigured
    ? "(`uiTree`, `findElements`, `waitTransient`, `screenshot`, `fastFindByImage`, `map.*`)"
    : "(`uiTree`, `findElements`, `waitTransient`, `screenshot`, `map.*`)";
  const clickRefBranch = isIos
    ? "\n    | { ref: string; longPress?: boolean; timeoutMs?: number; offset?: [dx: number, dy: number] }"
    : "";
  const swipeWithinRefBranch = isIos ? " | { ref: string }" : "";
  const parseTreePreferTarget = isIos
    ? "`tea.click(selector)` or `tea.click({ ref: node.ref })` when `node.ref` is present"
    : "`tea.click(selector)`";
  const clickTargetTail = visionConfigured
    ? "\n    | FastFindResult,"
    : ",";
  const windowFields =
    "{ id?, type, layer, bounds, focused, filtered, roots, find(pred), filter(pred), some(pred), every(pred) }";
  const nodeWindowNote = isIos
    ? "(owning window, or `null` if a tree has no `[window ...]` header)"
    : "(owning window or `null` in single-window unfiltered trees)";
  const windowHeaderBullet = isIos
    ? "- `uiTree()` always emits `[window id=<windowId> type=<app|system|...> layer=N bounds=[x1,y1][x2,y2] focused? filtered?]` headers in descending Z-order (for both single-window and multi-window trees, with `Window` as the direct root node under each expanded window)."
    : "- Single-window unfiltered `uiTree()` dumps omit `[window ...]` headers; when multiple windows exist or `windows` is passed, `uiTree()` emits `[window id=<windowId> type=<app|ime|system|...> layer=N bounds=[x1,y1][x2,y2] focused? filtered?]` headers in descending Z-order.";
  const offscreenBoundsNote = isIos
    ? "(off-screen nodes report `[0,0][0,0]` and receive no `@eN` refs)"
    : "(off-screen nodes report `[0,0][0,0]`)";
  const uiTreeSignatureLine = `tea.uiTree(opts?: { includeSystemUi?: boolean; includeInvisible?: boolean; windows?: string[] }): Promise<{ ${fgField}: string | null; tree: string; savedPath: string }> // saved to runs/<id>/trees/; omits invisible/off-screen nodes by default; pass windows to capture specific window IDs`;
  const transientScope = isIos
    ? "OS-level transient system notification banners"
    : "OS-level transient system toasts and notifications";
  return `# TEA Runtime API Reference

## Runtime Invariants
1. **Single-route execution, zero implicit fallback**: Every action stays on one explicit mechanism with no hidden cross-channel fallback or multi-step macro. \`tea.typeText\` operates **only** on the currently focused input field (no element lookup, click, focus polling, or clipboard fallback); focus via \`tea.click(...)\`, and use \`tea.setClipboard(...)\` / \`tea.pressKey(...)\` explicitly when needed.
2. **Pure observations, no auto-retry, no rollback**: Observation calls ${observationCalls} and \`parseTree(...)\` never mutate UI state or poll device events. All \`tea.*\` methods are async and never auto-retry; earlier actions are **not** rolled back on mid-script error or timeout—inspect current state before retrying.
3. **Dispatched != Completed (wait \`>= 200ms\` before \`uiTree()\` or \`typeText()\`)**: Actions return \`{ dispatched: true, detail?, warning? }\` before UI updates/animations finish. Pause \`>= 200ms\` (\`await new Promise((r) => setTimeout(r, 200))\`, or define a local helper—\`settle\` is not a built-in global) after any action before \`uiTree()\` or \`typeText()\` (and \`500–800ms\` after inertial \`tea.swipe(...)\` on scrollable feeds, or use zero-inertia \`tea.scroll(...)\`). If the tree still shows a mid-transition/clipped frame, wait briefly and re-read. Each \`tea_run_code\` call returns \`status\` (plus \`error\` on failure), a chronological \`timeline:\`, and a trailing \`<system-reminder>\` only on critical runtime events, \`uiTree()\` throttling, multi-window hints, or REPL reset.
4. **Batch safely & avoid rapid consecutive \`uiTree()\` calls**:
   - Inside one \`tea_run_code\`, batch consecutive actions, local branches, and observations; return to the model only on unknown branches, unexpected state, errors, or confirmation gates.
   - **Avoid tight-polling \`uiTree()\` (and rapid consecutive reads)**: Consecutive \`uiTree()\` calls with no UI-mutating action in between are spaced at least \`500ms apart\` (measured from the previous call's return; auto-delayed with a \`<system-reminder>\`) to avoid stalling the device accessibility service and flooding logs with duplicate snapshots. Reuse the last \`snap\` / \`parseTree(snap)\` instead of re-reading before each lookup (or call \`tea.click(selector)\` directly); every UI-mutating action (every action except \`setClipboard\`) resets this timer so post-action \`>= 200ms\` settle + \`uiTree()\` runs without penalty. Treat the 500ms guard as a safety guardrail, not an implicit sleep.
   - **Keep waiting mechanisms separated**: Selector \`timeoutMs\` defaults to \`0ms\` with no retry, extendable up to \`500ms\` via \`timeoutMs\` for brief micro-settle only (out-of-range fails with \`invalid_argument\`). Use \`waitTransient(...)\` **only** for ${transientScope} (returns \`{ matched, timedOut, ... }\` without throwing). For in-app async loading or state convergence, run a deadline-based bounded conditional poll (\`5–15s\` budget, \`500–800ms\` \`setTimeout\` pauses between \`uiTree()\` checks), breaking on target, error/empty state, or blocker.
   - **Window scope**: App windows, dialogs, permission prompts, on-screen keyboard, and focused system panels are included by default; pass \`{ includeSystemUi: true }\` only when you also need unfocused system bars/overlays (e.g. status bar, navigation bar).

## Worker Globals & Output (\`tea_run_code\`)
- Top-level TS types are erased and top-level \`const\` / \`let\` / \`function\` / \`class\` bindings persist across calls (safe to re-declare; bindings set before an error survive). \`eval\`, \`new Function\`, \`import\`, \`export\`, \`enum\`, \`namespace\`, and top-level \`return\` are rejected. \`setTimeout\` / \`clearTimeout\` are available (cleared when a run ends).
- Observation methods return values to your script only; call \`inspect(...values)\` (or \`console.*\`) to print selected data into \`timeline:\`. \`inspect\` displays strings as-is (e.g. \`inspect(snap.tree)\`), attaches \`ScreenshotHandle\` objects inline as images (works nested in arrays/objects/Maps/Sets and across turns; passing \`shot.savedPath\` prints only text, not an image), and formats other JS values. Both \`uiTree()\` and \`screenshot()\` auto-save to \`runs/<id>/trees/\` and \`runs/<id>/shots/\` and log paths in \`timeline:\`—do not redundantly pass \`.savedPath\` to \`inspect\`.
- Synchronous \`parseTree(treeOrResult)\` parses a compact tree string or \`{ tree }\` into nested nodes (\`.parent\`/\`.children\`/\`.depth\`/\`.window\` preserved; \`.parent\` and \`.window\` non-enumerable): \`.width\`, \`.height\`, \`.rotation\` (omitted when unknown), \`.windows\` (\`${windowFields}\`), \`.roots\`, node \`.window\` ${nodeWindowNote}, \`.bounds\` (\`.left/.top/.right/.bottom/.width/.height\`, \`.center: [x, y]\`), \`.visible\`, \`.invisible\`, \`.offscreen\`, \`.offscreenDirection\`, \`.clipped\`, \`.clippedEdges\`, booleans (\`.disabled\`, \`.checked\`, \`.focused\`, \`.selected\`, \`.password\`), metadata (\`.tag\`, \`.appId\`, \`.label\`, \`.text\`, \`.id\`, \`.hint\`), and \`.find(pred)\` / \`.filter(pred)\` / \`.some(pred)\` / \`.every(pred)\` on tree, windows, and nodes. Traversal is **pre-order DFS** (outer wrappers match before inner controls); prefer ${parseTreePreferTarget} over raw \`tea.click(node.bounds.center)\` (which bypasses \`ambiguous\` warnings and cross-window occlusion checks), or constrain \`tag\`/\`bounds\` first.

## UI Tree Annotations & Windows
- \`uiTree()\` starts with \`[WxH rotation=R]\` (or \`[WxH]\` when rotation is unknown) in physical pixels (1:1 with \`screenshot()\`; \`R\` = \`0\`/\`90\`/\`180\`/\`270\`). Each node line starts with a 0-indexed depth prefix \`d<N>\` and zero leading spaces (\`d0\` = window root, \`dN\` = child of nearest preceding \`d(N-1)\`; \`findElements()\` emits flat \`d0\` lines). Default omits invisible/off-screen nodes; pass \`{ includeInvisible: true }\` to include them tagged \`invisible\` / \`offscreen\` / \`offscreen=<dir>\` ${offscreenBoundsNote}. Cropped on-screen nodes carry directional \`clipped=bottom\` (etc.). Compact trees omit \`scrollable\` attributes on all nodes; test with \`tea.scroll(...)\` when content may extend past the viewport.
${windowHeaderBullet} When multiple expanded layers exist, pass \`windows: ["w..."]\` to capture only the target window(s) and cut snapshot latency/size.

## Core \`tea.*\` Signatures (All \`tea.*\` methods are async)
\`\`\`ts
// Shared return types
type ActionResult = { dispatched: true; detail?: string; warning?: string };
type ScreenshotHandle = { width: number; height: number; format: string; savedPath: string; };

// Introspection (works before preflight)
tea.getCapabilities(): Promise<{
  platform: string | null; activeSession: boolean; ${currentFgField}: string | null;
  runDir: string | null; visionConfigured: boolean; supportedKeys: string[];
  supportsAppEntry: boolean; supportsInputAppend: boolean; supportsElementRef: boolean; methods: string[];
}>

// Applications & Navigation (see platform section for listApps/openApp)
tea.openUrl(url: string | { url: string }): Promise<ActionResult>
tea.closeApp(appId: string | { appId: string }): Promise<ActionResult>

// Observation (pure reads; see platform section for waitTransient)
${uiTreeSignatureLine}
tea.findElements(selector: Selector & { includeSystemUi?: boolean; limit?: number }): Promise<{
  ${fgField}: string | null; matches: string; count: number;
}> // returns { ${fgField}, matches: "", count: 0 } on 0 matches (still throws invalid_selector / element_index_out_of_range)
tea.screenshot(): Promise<ScreenshotHandle> // pass handle itself to inspect(shot) to view image

// Actions (wait >= 200ms before uiTree(); see platform section for typeText and pressKey)
tea.click(
  target:
    | (Selector & { includeSystemUi?: boolean; longPress?: boolean; timeoutMs?: number; offset?: [dx: number, dy: number] })${clickRefBranch}
    | [x: number, y: number]
    | { x: number; y: number; unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number }${clickTargetTail}
  coordOpts?: { unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number }, // unit default "px" ("percent" is 0..100)
): Promise<ActionResult>
tea.setClipboard(textOrOpts: string | { text: string }): Promise<ActionResult> // clipboard write only (no UI interaction)
tea.scroll(
  opts:
    | {
        direction: "up" | "down" | "left" | "right"; // finger movement ("up" reveals below)
        within?: Selector${swipeWithinRefBranch} | { left: number; top: number; right: number; bottom: number; unit?: "px" | "percent" };
        distance?: number;   // 10..90 (% of container span, default 50)
        durationMs?: number; // 50..2000 (default adaptive 350/550/800/900ms)
        includeSystemUi?: boolean;
      }
    | { from: [number, number]; to: [number, number]; unit?: "px" | "percent"; durationMs?: number }, // unit default "px" ("percent" is 0..100); durationMs 50..2000
): Promise<ActionResult> // steady zero-inertia scroll (holds briefly before lifting); default for lists/pages
tea.swipe(
  opts:
    | {
        direction: "up" | "down" | "left" | "right"; // finger movement
        within?: Selector${swipeWithinRefBranch} | { left: number; top: number; right: number; bottom: number; unit?: "px" | "percent" };
        distance?: number;   // 10..90 (default 50)
        durationMs?: number; // 50..1000 (default 250ms)
        includeSystemUi?: boolean;
      }
    | { from: [number, number]; to: [number, number]; unit?: "px" | "percent"; durationMs?: number }, // unit default "px" ("percent" is 0..100); durationMs 50..1000
): Promise<ActionResult> // fast natural-inertia flick (lifts immediately); use for carousels, dismiss/reveal, pull-to-refresh, or flings

// App Map Queries (work before preflight; silent in timeline unless passed to inspect(res.report))
tea.map.overview(opts?: { workspaceRoot?: string; project?: string; root?: string; maxDepth?: number; includeAudit?: boolean }): Promise<{ initialized: boolean; multiple?: boolean; projects?: Array<{ project: string; project_dir: string; app_id?: string }>; report: string; project?: string; project_dir?: string; page_count?: number; feature_count?: number; domain_count?: number; audit_errors?: number; audit_warnings?: number }>
// map.inspect requires >= 1 of node | query | route | kind (node excludes query/route/kind; route excludes kind)
tea.map.inspect(opts: { workspaceRoot?: string; project?: string; node?: string; query?: string; route?: "page" | "layout" | "branch" | "modal" | "external"; kind?: "panel" | "section" | "overlay"; depth?: number; direction?: "in" | "out" | "both"; edgeTypes?: Array<"parent" | "nav" | "lateral" | "back" | "feature" | "domain" | "embed" | "index">; limit?: number }): Promise<{ project: string; app_id?: string; report: string }>
tea.map.route(opts: { workspaceRoot?: string; project?: string; from: string; to: string; maxHops?: number; alternatives?: number; exclude?: string[] }): Promise<{ project: string; found?: boolean; already_at?: boolean; routes?: unknown[]; report: string }>
\`\`\`

### Selector Rules
- \`Selector\`: \`matchText\`, \`matchLabel\`, \`matchType\`, \`matchId\`, \`anchorText\` (pairs with another \`match*\` field to scope repeated rows), \`matchIndex\` (0-based), \`matchMode?: "contains" | "exact" | "regex"\` (default \`"contains"\`).
- Portable regex subset: literals, \`[]\`, \`()\`, \`|\`, quantifiers, \`^\`/\`$\`, ASCII \`\\d\`/\`\\w\`/\`\\s\` (lookarounds, backreferences, nested classes, \`&&\`, and possessive quantifiers are rejected).
- **Deduplication & multi-match**: Same-window ghost nodes with identical type, text/label/id, and pixel bounds auto-dedupe. If a selector action still matches multiple distinct nodes and \`matchIndex\` is omitted, TEA acts on \`matchIndex=0\` and surfaces an \`ambiguous\` warning in \`ActionResult.warning\` and \`timeline:\`; narrow the selector or pass \`matchIndex\` when another target was intended (out-of-range \`matchIndex\` throws \`element_index_out_of_range\`).
- **Element click pixel offset (\`offset?: [dx, dy]\`)**: Optional on selector clicks${isIos ? " and `@eN` ref clicks" : ""} (including \`longPress: true\`; omitted = center). Shifts tap by \`[dx, dy]\` physical px from matched center (may fall outside the element's bounds, e.g. \`[0, -70]\`), rejects out-of-screen points without clamping, and still runs the cross-window occlusion guard.
`;
}

const ANDROID_PLATFORM_SECTION = `
## Platform Specification: Android (\`platform: "android"\`)
- **Identifiers & \`page\`**: \`appId\` = Android package name (e.g. \`"com.example.app"\`); \`matchType\` = widget class (e.g. \`"android.widget.Button"\` or \`"Button"\`); \`page\` = expanded \`pkg/FullActivity\` (e.g. \`"com.example.app/com.example.app.MainActivity"\`); Activity transitions emit shortened \`page_changed\` events.
- **Extra \`parseTree\` node fields**: \`.clickable\`, \`.longClickable\`, \`.checkable\`, \`.focusable\` (booleans), and \`.inputType\` (optional number).
- **Selective window capture (\`windows?: string[]\`)**: Multi-window or filtered dumps emit lifetime-scoped IDs \`id=w<windowId>\` (\`win.id\`, \`win.filtered\`). Passing \`windows: ["w..."]\` expands matching windows plus focused system windows (\`type=system\` + \`focused\`), skipping unrequested subtrees (\`[window id=w... filtered]\`). During Android modal \`Dialog\`s, Android OS exposes only the top modal window.
- **\`typeText\` & clipboard paste**: Single immediate probe of the focused input via Android \`ACTION_SET_TEXT\` (no selector/click/polling). Default (\`append: false\`) replaces text (\`""\` clears atomically); \`{ append: true }\` appends. Fails immediately with \`no_focus\`, \`not_editable\`, or \`set_text_rejected\`—when rejected, focus the field, call \`tea.setClipboard(text)\`, and chain \`tea.pressKey("paste")\`.
- **Diagnostics & manual input**: Crashes and ANRs write \`crash-*.log\` / \`anr-*.log\` under \`runs/<id>/logs/\`, log in \`timeline:\`, and emit a \`<system-reminder>\`. Manual physical interactions (\`user_interaction\`) emit a \`<system-reminder>\` on the next \`tea_run_code\` return.

\`\`\`ts
// Android-specific tea.* signatures
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{
  total: number; matched: number; query?: string;
  apps: Array<{ appId: string; name: string | null; entries?: string[] }>;
}>
tea.openApp(appIdOrOpts: string | { appId: string; entry?: string }, opts?: { entry?: string }): Promise<ActionResult>
tea.typeText(
  textOrOpts: string | { text: string; append?: boolean },
  opts?: { append?: boolean },
): Promise<ActionResult> // focused input only; default replaces ("" clears), append: true appends
tea.pressKey(
  key: "home" | "enter" | "backspace" | "paste" | "back" | "recents" | "notifications" | { key: "home" | "enter" | "backspace" | "paste" | "back" | "recents" | "notifications"; count?: number },
  opts?: { count?: number },
): Promise<ActionResult>
tea.waitTransient(opts: {
  matchText: string;
  matchMode?: "contains" | "exact" | "regex"; // default "contains"
  timeoutMs?: number; // 100..5000, default 3000
}): Promise<
  | { matched: true; timedOut: false; kind: "toast" | "notification"; text: string; elapsedMs: number }
  | { matched: false; timedOut: true; elapsedMs: number }
>
\`\`\`
`;

type IosPlatformVariant = "ios-simulator" | "ios-device";

function buildIosPlatformSection(platform: IosPlatformVariant): string {
  const isDevice = platform === "ios-device";
  const bullets = [
    ...(isDevice
      ? [
          "- **Device prerequisites & `device_locked`**: Physical device must be paired, unlocked, with Developer Mode enabled and helper signing trusted. Locked screen fails explicitly with `device_locked`.",
        ]
      : []),
    '- **Identifiers & `app`**: `appId` = iOS bundle ID (e.g. `"com.example.App"`); `matchType` = element type (e.g. `"Button"`, `"TextField"`, `"StaticText"`); `app` = foreground `bundleId` (or `null`); transitions emit `app_changed`. All coordinates and `screenshot()` (orientation-normalized JPEG) use unified physical pixels (`px`).',
    '- **Short refs (`@eN`), `UIWindow`s & extra `parseTree` fields**: Visible `uiTree()` nodes carry `@eN` right after `d<N>` (e.g. `d3 @e9 Link text="Diamonds" [798,315][1011,375]`). Extra node fields: `.ref` (`"@e9"`), `.value`; windows expose `.id` (`"w37384442"`) and `.filtered`. Trees preserve active app native `UIWindow`s (including floating overlays and keyboard) alongside `SpringBoard` overlays (`type=system`). Large trees cap depth/nodes with a `... truncated (...)` footer.',
    '- **Selective window capture (`windows?: string[]`)**: Omit `windows` to expand all visible windows; pass `["w..."]` to capture only matching windows. Boundaries: (1) **OS-level windows only** (native `UIWindow`s, not subviews); (2) **Blocking system alerts always auto-expand** (`SpringBoard` `type=system` + `focused`); (3) **Lifetime-scoped IDs** (closed/recreated windows may get new IDs); (4) **Filtered placeholders preserved** (`[window id=... filtered]`, `win.filtered === true`, empty `.roots`, zero `@eN` refs).',
    '- **Element-ref targeting (`{ ref }`)**: Pass `{ ref: "@e9", longPress?, timeoutMs?, offset? }` to `tea.click(...)` or `within: { ref: "@e31" }` to `tea.scroll` / `tea.swipe` (cannot mix with selector fields, `includeSystemUi`, or coordinates; reuses latest `uiTree()` window scope). Live-verified before dispatch; missing/off-screen elements fail with `stale_element` (re-run `tea.uiTree()`).',
    '- **Occlusion guard (`target_occluded`)**: Selector and `@eN` clicks verify liveness and cross-process / cross-window obstruction (`SpringBoard` alerts or higher `UIWindow`s). Partially covered controls auto-tap an unobstructed visible point unless a non-zero `offset` is given (which taps `center + offset` while still checking occlusion).',
    '- **`typeText`, clipboard paste & `pressKey`**: `tea.typeText` dispatches keyboard input to the focused field only (no selector/tap/auto-clear; `""` and `append` rejected; exempt from `app_not_ready` / `target_occluded`; verify effect via `uiTree()` / `screenshot()`, clear via clear button or `pressKey("backspace", { count })`). `tea.setClipboard(text)` writes `UIPasteboard` with zero UI side effects; to paste, click or `longPress: true` the field and tap Paste (allow `Allow Paste` prompt if shown). `pressKey` supports `"home"`, `"enter"`, `"backspace"` (others throw `unsupported_key`).',
    '- **Cold-start & `tea.isAccessibilityReady(appIdOrOpts?)`**: `openApp(appId)` dispatches launch only. Poll lightweight `tea.isAccessibilityReady(appId)` (or zero-arg for foreground app; does not trigger 500ms `uiTree()` pacing) until `ready === true` before `uiTree()` / `findElements()` / selector or ref actions (which fail fast with `app_not_ready`, while `screenshot()`, coordinate clicks, `typeText`, `pressKey`, `closeApp`, and `openUrl` remain usable). When `ready === false`, inspect `elapsedMs`, `remainingMs`, and `detail` to decide whether to continue waiting. If the first `uiTree()` after readiness is an empty launch shell, poll briefly for content.',
    '- **`waitTransient` & Diagnostics**: `waitTransient` monitors system notification banners (`kind: "notification"`; custom in-app toasts appear in `uiTree()`). `.ips` Crash reports and Watchdog terminations (`0x8badf00d`) write `crash-*.log` / `watchdog-*.log` under `runs/<id>/logs/` and emit a `<system-reminder>`.',
    ...(!isDevice
      ? [
          "- **Simulator keyboard state**: `tea.getCapabilities()` also returns `hardwareKeyboardConnected: boolean | null` (live hardware-keyboard connection state).",
        ]
      : []),
  ];
  return `
## Platform Specification: iOS (\`platform: "${platform}"\`)
${bullets.join("\n")}

\`\`\`ts
// iOS-specific tea.* signatures
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{
  total: number; matched: number; query?: string;
  apps: Array<{ appId: string; name: string | null }>;
}>
tea.openApp(appIdOrOpts: string | { appId: string }): Promise<ActionResult> // dispatches launch only; poll tea.isAccessibilityReady(appId) until ready === true
tea.isAccessibilityReady(appIdOrOpts?: string | { appId?: string }): Promise<{
  ready: boolean;
  app: string | null;
  elapsedMs?: number;   // present when ready === false
  remainingMs?: number; // present when ready === false (ms before current tea_run_code timeout)
  detail?: string;      // elapsed time, remaining timeout, and reason
}>
tea.typeText(textOrOpts: string | { text: string }): Promise<ActionResult> // focused input only (empty string & append rejected)
tea.pressKey(
  key: "home" | "enter" | "backspace" | { key: "home" | "enter" | "backspace"; count?: number },
  opts?: { count?: number },
): Promise<ActionResult>
tea.waitTransient(opts: {
  matchText: string;
  matchMode?: "contains" | "exact" | "regex"; // default "contains"
  timeoutMs?: number; // 100..5000, default 3000
}): Promise<
  | { matched: true; timedOut: false; kind: "notification"; text: string; elapsedMs: number }
  | { matched: false; timedOut: true; elapsedMs: number }
>
\`\`\`
`;
}

const PLATFORM_GUIDANCE: Record<TargetPlatform, string> = {
  android: ANDROID_PLATFORM_SECTION,
  "ios-simulator": buildIosPlatformSection("ios-simulator"),
  "ios-device": buildIosPlatformSection("ios-device"),
};

const VISION_CONFIGURED_GUIDANCE = `
## Sub-Second Visual Localization (\`tea.fastFindByImage\`)
- **Latency**: \`tea.fastFindByImage(...)\` runs in **<1s** with zero raw-image context cost vs **20–60s** for a full \`inspect(shot)\` main-model turn.
- **Use proactively for**: (1) missing-tree/custom-drawn controls (video/canvas/map/floating icons — pass result directly to \`tea.click(found)\`); (2) disambiguating unlabeled/duplicate icons via concise English visual + positional description; (3) auto-hiding HUDs or in-script \`tap -> locate -> tap\` chains; (4) bounded visual polling loops.
- **Do NOT use when**: (1) UI tree already has a clear selector; (2) full-screen layout/dense-text reading or archive shot selection is needed (use \`inspect(shot)\`); (3) a call returned \`present: false\` or \`refused: true\` — pass the same \`shot\` to \`inspect(shot)\` instead of blind-retrying.
\`\`\`ts
tea.fastFindByImage(
  shot: ScreenshotHandle,
  target: string, // concise literal positive English description
  opts?: { minPresenceProbability?: number }, // 0.01..1.0, default 0.75
): Promise<FastFindResult>
tea.fastFindByImage(opts: { shot: ScreenshotHandle; target: string; minPresenceProbability?: number }): Promise<FastFindResult>
tea.fastFindByImage(opts: { shot: ScreenshotHandle; targets: Record<string, string>; minPresenceProbability?: number }): Promise<Record<string, FastFindResult>> // 1..8 named targets in parallel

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
- \`tea.fastFindByImage(...)\` is NOT configured in this environment and fails with \`vision_not_configured\`; do not call it. Use \`uiTree()\`, \`findElements()\`, \`inspect(await tea.screenshot())\`, and coordinate \`tea.click([x, y])\` / \`tea.scroll(...)\` / \`tea.swipe(...)\` instead.
`;

function buildOrchestrationPatterns(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const fgField = isIos ? "app" : "page";
  const iosColdLaunchBlock = isIos
    ? `

// 2C. iOS cold launch: wall-clock + remainingMs-aware deadline poll on isAccessibilityReady(bundleId), then poll briefly past any empty launch shell
const bundleId = "<bundle-id>";
await tea.openApp(bundleId);
const readyDeadline = Date.now() + 30_000;
let readyState = await tea.isAccessibilityReady(bundleId);
while (
  !readyState.ready &&
  Date.now() < readyDeadline &&
  (readyState.remainingMs === undefined || readyState.remainingMs > 5_000)
) {
  await settle(500);
  readyState = await tea.isAccessibilityReady(bundleId);
}
if (!readyState.ready) {
  // Inspect readyState.elapsedMs / readyState.remainingMs / readyState.detail to decide whether to continue waiting or hand off early
  inspect("launch-not-ready", readyState, await tea.screenshot());
} else {
  const contentDeadline = Date.now() + 5_000;
  while (Date.now() < contentDeadline) {
    snap = await tea.uiTree();
    if (
      parseTree(snap).find(
        (n) =>
          n.visible &&
          n.tag !== "Application" &&
          n.tag !== "Window" &&
          Boolean(n.text || n.label || n.id),
      )
    ) {
      break;
    }
    await settle(600);
  }
}`
    : "";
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
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms)); // local helper (not a built-in global)

// 1. State cursor reuse + baseline diff + early handoff (pass snap in/out of helpers too)
let snap = prevSnap ?? (await tea.uiTree());
const before = parseTree(snap).find((n) => n.id === "<state-id>")?.text ?? null;
await tea.click({ matchText: "<action>" });
await settle(200); // >= 200ms UI settle (UI-mutating actions reset the 500ms throttle)
snap = await tea.uiTree();
const after = parseTree(snap).find((n) => n.id === "<state-id>")?.text ?? null;
inspect({ passed: before !== after, before, after, ${fgField}: snap.${fgField} });
if (after !== "<expected>") inspect("handoff", snap.${fgField}, snap.tree);

// 1B. Focused text entry (click to focus, wait >= 200ms for focus/keyboard settle, then typeText)
await tea.click({ matchId: "<input-id>" });
await settle(200);
await tea.typeText("<text>");
await settle(200);

// 2A. Bounded scroll search with visible-text boundary fingerprint (scroll stops with zero inertia and resets the 500ms throttle; wait >= 200ms before re-reading)
let prevSig = "";
for (let i = 0; i < 8; i += 1) {
  const tree = parseTree(snap);
  if (tree.find((n) => n.visible && n.text?.includes("<target>"))) break;
  const sig = tree.filter((n) => n.visible && n.text).map((n) => n.text).join("|");
  if (sig === prevSig) break;
  prevSig = sig;
  await tea.scroll({ direction: "up", distance: 55 });
  await settle(250);
  snap = await tea.uiTree();
}

// 2B. Bounded conditional poll for in-app async loading / state convergence (5–15s deadline budget, explicit 500–800ms sleep between uiTree() checks; break immediately on target, error/empty state, or blocker)
const deadline = Date.now() + 10_000;
while (Date.now() < deadline) {
  snap = await tea.uiTree();
  const tree = parseTree(snap);
  if (
    tree.find(
      (n) =>
        n.visible &&
        (n.text?.includes("<ready>") || n.text?.includes("<error-or-blocker>")),
    )
  ) {
    break;
  }
  await settle(600);
}${iosColdLaunchBlock}${visualBlock}
\`\`\`
`;
}

function buildRecoveryGuidance(platform: TargetPlatform, visionConfigured: boolean): string {
  const ambiguousTail = visionConfigured
    ? "or disambiguate visually via `tea.fastFindByImage(...)`"
    : "or inspect via `inspect(await tea.screenshot())` and tap coordinates with `tea.click([x, y])`";
  const ambiguousRow =
    `| \`ambiguous\` (warning) | Multi-match selector action acted on \`matchIndex=0\` by default (identical-bounds duplicates are auto-deduped); if another target was intended, narrow with \`anchorText\`, \`matchId\`, \`matchLabel\`, \`matchType\`, or \`matchMode: "exact"\`, pick \`matchIndex\` after \`uiTree()\`/\`findElements()\`, ${ambiguousTail}. |`;

  const rows: string[] = [];
  for (const entry of listReferenceRecoveryEntries(platform, visionConfigured)) {
    const cell = `${entry.summary} ${entry.next}`.replaceAll("|", "\\|");
    rows.push(`| \`${entry.code}\` | ${cell} |`);
    if (entry.code === "element_index_out_of_range") {
      rows.push(ambiguousRow);
    }
  }

  return `
## Error-Code Recovery Quick Table
| Code | Meaning & Next Step |
|---|---|
${rows.join("\n")}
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
  const corePart = buildCoreSection(platform, visionConfigured);
  const platformPart = PLATFORM_GUIDANCE[platform];
  const visionPart = visionConfigured
    ? VISION_CONFIGURED_GUIDANCE
    : VISION_UNCONFIGURED_GUIDANCE;
  const patternsPart = buildOrchestrationPatterns(platform, visionConfigured);
  const recoveryPart = buildRecoveryGuidance(platform, visionConfigured);
  return `${mismatchNotice}${corePart}${platformPart}${visionPart}${patternsPart}${recoveryPart}`.trim();
}
