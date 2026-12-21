import { isIosPlatform, type TargetPlatform } from "./protocol/schemas.js";

export interface ApiReferencePort {
  hasJevService(): boolean;
}

/**
 * Compact top-level instructions returned during MCP initialization.
 * Strictly capped at <= 600 bytes and kept platform-neutral.
 */
export const SERVER_INSTRUCTIONS =
  "Mobile UI testing server with 4 tools. " +
  "Query local archives via `tea.map.*` in `tea_run_code`, align scope and boundaries with the user, then call `preflight` to bind a device and create `runs/<id>/` (`trace.jsonl`, `shots/`, `trees/`, `logs/`). " +
  "Call `tea_get_api_reference({})` after `preflight` (or `{ platform }` when known; re-call on platform switch) before device-driving `tea_run_code`. " +
  "Run persistent async TS/JS in `tea_run_code` with `tea.*` and `inspect(...)`. " +
  "Use `landing` to close.";

function buildCoreSection(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const fgField = isIos ? "app" : "page";
  const currentFgField = isIos ? "currentApp" : "currentPage";
  const clickTargetUnion = visionConfigured
    ? "string | [number, number] | Selector | FastFindResult"
    : "string | [number, number] | Selector";
  const windowHeaderRule = isIos
    ? "`uiTree()` always emits `[window id=w... type=<app|system|...> layer=N bounds=[x1,y1][x2,y2] focused? filtered?]` headers in descending Z-order."
    : "Multi-window or `windows`-filtered `uiTree()` dumps emit `[window id=w... type=<app|ime|system|...> layer=N bounds=[x1,y1][x2,y2] focused? filtered?]` headers in descending Z-order.";
  const transientScope = isIos
    ? 'OS-level system notification banners (`kind: "notification"`)'
    : 'OS-level system toasts and notifications (`kind: "toast" | "notification"`)';
  const simKeyboardField =
    platform === "ios-simulator" ? " hardwareKeyboardConnected?: boolean | null;" : "";

  return `# TEA Runtime API Reference

## Runtime Invariants
1. **Single-route, no fallback/retry/rollback**: Actions stay on one explicit mechanism. \`tea.typeText\` types into the focused input only (focus via \`tea.click\`; paste via \`tea.setClipboard\`). Observations are pure reads; errors return \`[code] ... | next: <recovery>\`.
2. **Dispatched != Completed**: Actions return before animations settle; pause \`await tea.sleep(200)\` (\`500–800ms\` after \`swipe\`) before \`uiTree()\` or \`typeText()\`.
3. **Batch & pace \`uiTree()\`**: Consecutive read-only \`uiTree()\` calls throttle to \`>= 500ms\` apart (actions except \`setClipboard\` reset timer); reuse \`snap\` and sleep \`500ms\` in polls.
4. **Waiting boundaries**: Selector \`timeoutMs\` defaults to \`0ms\` (max \`500ms\`). Use \`waitTransient\` only for ${transientScope}. App windows, dialogs, keyboard, and focused system alerts are included by default; pass \`includeSystemUi: true\` only for unfocused system bars.

## Worker Globals
- Top-level TS types erase; \`const\`/\`let\`/\`function\`/\`class\` persist (\`eval\`, \`new Function\`, \`import\`, \`export\`, \`enum\`, \`namespace\`, top-level \`return\` rejected). Use \`await tea.sleep(ms)\` for abortable delays (\`setTimeout\`/\`clearTimeout\` also available).
- \`inspect(...values)\` emits text or attaches \`ScreenshotHandle\` images (\`uiTree()\`/\`screenshot()\` auto-save; omit \`.savedPath\`).

## Query a snapshot
- Query \`snap\` from \`await tea.uiTree()\` directly. Use \`snap.tree\` for display. Snapshots, windows and nodes support \`Queryable\` locally in pre-order DFS (self before children).
- \`find\` and \`byRef\` return the first match. Use \`filter\` to check uniqueness.
- \`node.closest(m: UiNodeMatcher): UiNode | null\` checks self then parents until a match. For example, \`label.closest({ matchType: "Button", matchMode: "exact" })\` finds the nearest button containing a label.
- \`UiNode\` has \`.ref/.tag/.depth/.text/.label/.value/.id/.hint/.appId/.bounds\` (nullable, \`.left/.top/.right/.bottom/.width/.height/.center\`), \`.visible/.invisible/.offscreen/.offscreenDirection/.clipped/.clippedEdges/.disabled/.checked/.focused/.selected/.password\`, \`.parent/.children/.window\` (\`children\` is an array). Use \`matchType\` for the tag, a predicate for bounds.

## Compact UI Tree, Component Refs & Diffing
- Header \`[WxH rotation=R]\` in physical px (1:1 with \`screenshot()\`); lines use depth prefix \`d<N>\`. Default omits invisible/off-screen nodes (\`includeInvisible: true\` tags them with \`[0,0][0,0]\`, no ref).
- **Short refs (\`@[0-9a-z]{6}\`, 7–8 on collision)**: A component ref (e.g. \`d3 @7k2mpq Button text="OK"\`) can repeat in a tree. Refs are cached (1024-entry LRU) and checked live. Using \`node.ref\` for \`click\`, \`drag\` or \`within\` can return \`stale_element\`.
- **Windows & \`snap.diff(base)\`**: ${windowHeaderRule} Pass \`windows: ["w..."]\` to filter windows (focused system alerts still expand). Pure zero-IPC \`after.diff(before)\` emits compact \`+\`/\`-\` deltas (\`[diff unchanged]\`, or \`[diff fallback=context_changed|diff_too_large]\` + \`after.tree\` on app/window change or >65% size); \`snap.tree\` is always full.

## Core \`tea.*\` Signatures (All \`tea.*\` methods are async)
\`\`\`ts
type ActionResult = { dispatched: true; detail?: string; warning?: string };
type ScreenshotHandle = { width: number; height: number; format: string; savedPath: string };
type Selector = {
  matchText?: string; matchLabel?: string; matchType?: string; matchId?: string;
  anchorText?: string; // requires another match* field
  matchIndex?: number; matchMode?: "contains" | "exact" | "regex"; // default "contains"
};
type Target = ${clickTargetUnion}; // "@7k2mpq" ref | [x, y] | Selector${visionConfigured ? " | FastFindResult" : ""}
type Rect = { left: number; top: number; right: number; bottom: number; unit?: "px" | "percent" }; // default "px"; percent 0..100

// Introspection & timing (getCapabilities works before preflight)
tea.getCapabilities(): Promise<{
  platform: string | null; activeSession: boolean; helperReachable: boolean; ${currentFgField}?: string | null;
  runDir: string | null; visionConfigured: boolean; supportedKeys: string[];
  supportsAppEntry: boolean; supportsInputAppend: boolean; supportsElementRef: boolean;${simKeyboardField} methods: string[];
}>
tea.sleep(ms: number): Promise<{ sleptMs: number }> // abortable delay, integer 0..60000

// Applications & navigation (see platform section for openApp/listApps)
tea.closeApp(appId: string): Promise<ActionResult>
tea.openUrl(url: string): Promise<ActionResult>

// Observation
type UiNodeQuery = { matchText?: string; matchLabel?: string; matchType?: string; matchId?: string; matchMode?: "contains" | "exact" | "regex"; visible?: boolean }; // default matchMode "contains"
type UiNodeMatcher = ((node: UiNode) => unknown) | UiNodeQuery; // synchronous predicates only
type Queryable = { find(m: UiNodeMatcher): UiNode | null; filter(m: UiNodeMatcher): UiNode[]; some(m: UiNodeMatcher): boolean; every(m: UiNodeMatcher): boolean; byRef(ref: string): UiNode | null };
type UiWindow = Queryable & { id?: string; type: string; layer: number | null; bounds: UiBounds | null; focused: boolean; filtered: boolean; roots: UiNode[] };
type UiTreeSnapshot = Queryable & { // frozen, parsed lazily
  ${fgField}: string | null; tree: string; savedPath: string;
  readonly width: number | null; readonly height: number | null; readonly rotation?: number;
  readonly windows: UiWindow[]; readonly roots: UiNode[];
  diff(base: UiTreeSnapshot | string): string;
};
tea.uiTree(opts?: {
  includeSystemUi?: boolean; includeInvisible?: boolean; windows?: string[];
}): Promise<UiTreeSnapshot>
tea.screenshot(): Promise<ScreenshotHandle>

// Actions (see platform section for typeText/pressKey)
tea.click(
  target: Target,
  opts?:
    | { includeSystemUi?: boolean; longPress?: boolean; durationMs?: number; timeoutMs?: number; offset?: [number, number] } // Selector (omit includeSystemUi for @ref)
    | { unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number }, // [x, y] / vision
): Promise<ActionResult>
tea.setClipboard(text: string): Promise<ActionResult> // clipboard write only
tea.scroll(
  opts:
    | { direction: "up" | "down" | "left" | "right"; /* finger movement ("up" reveals below) */ within?: string | Selector | Rect; distance?: number /* 10..90, default 50 */; durationMs?: number; includeSystemUi?: boolean }
    | { from: [number, number]; to: [number, number]; unit?: "px" | "percent" /* default "px"; percent 0..100 */; durationMs?: number }, // durationMs 50..2000; zero-inertia (holds briefly before lift)
): Promise<ActionResult>
tea.swipe(
  opts:
    | { direction: "up" | "down" | "left" | "right"; /* finger movement */ within?: string | Selector | Rect; distance?: number /* 10..90, default 50 */; durationMs?: number; includeSystemUi?: boolean }
    | { from: [number, number]; to: [number, number]; unit?: "px" | "percent" /* default "px"; percent 0..100 */; durationMs?: number }, // durationMs 50..1000; inertial flick
): Promise<ActionResult>
tea.drag(
  from: Target,
  to: Target,
  opts?: {
    unit?: "px" | "percent"; holdStartMs?: number /* 0..5000, default 400 */; durationMs?: number /* 50..3000, default 450 */; holdEndMs?: number /* 0..2000, default 150 */;
    includeSystemUi?: boolean; fromOffset?: [number, number]; toOffset?: [number, number];
  },
): Promise<ActionResult> // press-hold-move-hold-release (reorder handles, sliders, drag-and-drop)

// App Map queries (work before preflight)
tea.map.overview(opts?: { workspaceRoot?: string; project?: string; root?: string; maxDepth?: number; includeAudit?: boolean }): Promise<{ initialized: boolean; multiple?: boolean; projects?: Array<{ project: string; project_dir: string; app_id?: string }>; report: string; project?: string; project_dir?: string; page_count?: number; feature_count?: number; domain_count?: number; audit_errors?: number; audit_warnings?: number }>
tea.map.inspect(opts?: { workspaceRoot?: string; project?: string; node?: string; query?: string; route?: "page" | "layout" | "branch" | "modal" | "external"; kind?: "panel" | "section" | "overlay"; depth?: number; direction?: "in" | "out" | "both"; edgeTypes?: Array<"parent" | "nav" | "lateral" | "back" | "feature" | "domain" | "embed" | "index">; limit?: number }): Promise<{ project: string; app_id?: string; report: string }> // node excludes query/route/kind; route excludes kind
tea.map.route(opts: { workspaceRoot?: string; project?: string; from: string; to: string; maxHops?: number; alternatives?: number; exclude?: string[] }): Promise<{ project: string; found?: boolean; already_at?: boolean; routes?: unknown[]; report: string }>
\`\`\`

### Selector & Offset Rules
- Portable regex subset: literals, \`[]\`, \`()\`, \`|\`, quantifiers, \`^\`/\`$\`, ASCII \`\\d\`/\`\\w\`/\`\\s\` (lookarounds/backreferences/nested classes rejected).
- If a selector matches multiple targets, omitting \`matchIndex\` acts on the first with an \`ambiguous\` warning.
- \`offset?: [dx, dy]\` shifts ref/selector taps by physical px from center (rejects out-of-screen without clamping; preserves occlusion guard).
`;
}

const ANDROID_PLATFORM_SECTION = `
## Platform Specification: Android (\`platform: "android"\`)
- **Identifiers & \`page\`**: \`appId\` = package name; \`matchType\` = widget class (e.g. \`"Button"\`); \`page\` = \`pkg/FullActivity\`. Extra \`uiTree()\` node fields: \`.clickable\`, \`.longClickable\`, \`.checkable\`, \`.focusable\`, \`.inputType\`.
- **\`typeText\` & paste**: Immediate \`ACTION_SET_TEXT\` on focused input only. Default replaces (\`""\` clears); \`{ append: true }\` appends. If rejected, focus field + \`tea.setClipboard(text)\` + \`tea.pressKey("paste")\`.
- **Diagnostics**: Crashes/ANRs write \`runs/<id>/logs/\` and emit \`<system-reminder>\`; manual touches emit \`user_interaction\`.

\`\`\`ts
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{ total: number; matched: number; query?: string; apps: Array<{ appId: string; name: string | null; entries?: string[] }> }>
tea.openApp(appId: string, opts?: { entry?: string }): Promise<ActionResult>
tea.typeText(text: string, opts?: { append?: boolean }): Promise<ActionResult>
tea.pressKey(key: "home" | "enter" | "backspace" | "paste" | "back" | "recents" | "notifications", opts?: { count?: number }): Promise<ActionResult>
tea.waitTransient(opts: { matchText: string; matchMode?: "contains" | "exact" | "regex"; timeoutMs?: number /* 100..5000, default 3000 */ }): Promise<{ matched: true; timedOut: false; kind: "toast" | "notification"; text: string; elapsedMs: number } | { matched: false; timedOut: true; elapsedMs: number }>
\`\`\`
`;

type IosPlatformVariant = "ios-simulator" | "ios-device";

function buildIosPlatformSection(platform: IosPlatformVariant): string {
  const isDevice = platform === "ios-device";
  const bullets = [
    ...(isDevice
      ? [
          "- **Device prerequisites**: Must be paired, unlocked (`device_locked` if locked), Developer Mode enabled, and helper signing trusted.",
        ]
      : [
          "- **Simulator keyboard**: `tea.getCapabilities().hardwareKeyboardConnected` reports live hardware keyboard state.",
        ]),
    '- **Identifiers & `app`**: `appId` = bundle ID; `matchType` = element type (e.g. `"Button"`, `"TextField"`). `uiTree()` nodes also expose `.value`.',
    "- **Cold-start readiness**: `openApp(appId)` dispatches launch only. Poll `tea.isAccessibilityReady(appId?)` (does not trigger 500ms `uiTree` throttle) until `ready === true` before `uiTree()` / selector / ref calls; if the first `uiTree()` is an empty launch shell, poll briefly for content.",
    '- **`typeText`, paste & keys**: `typeText(text)` types into the focused field (`""` and `append` rejected; clear via clear button or `pressKey("backspace", { count })`). To paste after `setClipboard(text)`, tap or `longPress: true` the field, tap Paste (allow `Allow Paste` prompt if shown). `pressKey` supports `"home" | "enter" | "backspace"`.',
    "- **Toasts & diagnostics**: `waitTransient` monitors OS notification banners only (in-app custom toasts appear in `uiTree()`). `.ips` Crash/Watchdog reports write `runs/<id>/logs/` and emit `<system-reminder>`.",
  ];
  return `
## Platform Specification: iOS (\`platform: "${platform}"\`)
${bullets.join("\n")}

\`\`\`ts
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{ total: number; matched: number; query?: string; apps: Array<{ appId: string; name: string | null }> }>
tea.openApp(appId: string): Promise<ActionResult> // poll tea.isAccessibilityReady(appId) until ready === true
tea.isAccessibilityReady(appId?: string): Promise<{ ready: boolean; app: string | null; elapsedMs?: number; remainingMs?: number; detail?: string }>
tea.typeText(text: string): Promise<ActionResult>
tea.pressKey(key: "home" | "enter" | "backspace", opts?: { count?: number }): Promise<ActionResult>
tea.waitTransient(opts: { matchText: string; matchMode?: "contains" | "exact" | "regex"; timeoutMs?: number /* 100..5000, default 3000 */ }): Promise<{ matched: true; timedOut: false; kind: "notification"; text: string; elapsedMs: number } | { matched: false; timedOut: true; elapsedMs: number }>
\`\`\`
`;
}

const PLATFORM_GUIDANCE: Record<TargetPlatform, string> = {
  android: ANDROID_PLATFORM_SECTION,
  "ios-simulator": buildIosPlatformSection("ios-simulator"),
  "ios-device": buildIosPlatformSection("ios-device"),
};

const VISION_CONFIGURED_GUIDANCE = `
## Visual Localization (\`tea.fastFindByImage\`)
- Runs in **<1s** with zero raw-image context cost. Use for custom-drawn/unlabeled controls or transient HUDs (pass result directly to \`tea.click(found)\` / \`tea.drag\`). Do not use when UI tree already has a clear ref/selector, or to blind-retry \`present: false\` / \`refused: true\` (escalate with \`inspect(shot)\`).
\`\`\`ts
tea.fastFindByImage(shot: ScreenshotHandle, target: string /* concise positive English */, opts?: { minPresenceProbability?: number /* 0.01..1.0, default 0.75 */ }): Promise<FastFindResult>
tea.fastFindByImage(opts: { shot: ScreenshotHandle; target?: string; targets?: Record<string, string | { target: string; minPresenceProbability?: number }> /* 1..8 parallel */; minPresenceProbability?: number }): Promise<FastFindResult | Record<string, FastFindResult>>
type FastFindResult =
  | { ok: true; kind: "locate"; present: boolean; presenceProbability: number; confidence?: number; box?: { left: number; top: number; right: number; bottom: number }; center?: { x: number; y: number }; expectedWidth?: number; expectedHeight?: number; description?: string }
  | { ok: false; kind: "locate"; refused: true; error: string };
\`\`\`
`;

const VISION_UNCONFIGURED_GUIDANCE = `
## Visual Localization (\`tea.fastFindByImage\` Not Configured)
- Not configured in this environment (fails with \`vision_not_configured\`); use \`uiTree()\`, \`inspect(await tea.screenshot())\`, and coordinates instead.
`;

function buildOrchestrationPatterns(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const iosNote = isIos
    ? "\n- **iOS cold launch**: After `openApp(bundleId)`, poll `isAccessibilityReady(bundleId)` every `500ms` until `ready === true` (respecting `remainingMs > 5000`)."
    : "";
  const visualNote = visionConfigured
    ? "\n- **Visual fallback**: `const loc = await tea.fastFindByImage(shot, desc); if (loc.ok && loc.present) await tea.click(loc); else inspect(shot, loc);`"
    : "";

  return `
## Orchestration Principles & Minimal Skeletons
- Prefer a ref or selector. Reserve coordinates for controls without a usable target.
- Stop scrolling when visible text stops changing. Bound polls by time.
- On unexpected state, inspect the relevant nodes or screenshot before acting again.${iosNote}${visualNote}

\`\`\`ts
// For repeated controls, match the title and button to the same nearest row.
const before = await tea.uiTree();
const isRow = n => n.tag === "<row type>";
const titles = before.filter(n => n.text === "<title>");
const row = titles.length === 1 ? titles[0].closest(isRow) : null;
const hits = row?.filter(n =>
  n.tag === "<control type>" && n.text === "<action>" && n.closest(isRow) === row
) ?? [];
if (hits.length === 1 && hits[0].ref && !hits[0].disabled) {
  await tea.click(hits[0].ref);
  await tea.sleep(200);
  inspect((await tea.uiTree()).diff(before));
} else inspect(titles.length, hits.map(n => [n.ref, n.disabled]));
\`\`\`

\`\`\`ts
// Bounded poll
const deadline = Date.now() + 10_000;
while (Date.now() < deadline) {
  const cur = await tea.uiTree();
  if (cur.some({ matchText: "<ready>" })) break;
  await tea.sleep(500);
}
\`\`\`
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
  server: ApiReferencePort,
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
  const visionPart = visionConfigured ? VISION_CONFIGURED_GUIDANCE : VISION_UNCONFIGURED_GUIDANCE;
  const patternsPart = buildOrchestrationPatterns(platform, visionConfigured);
  return `${mismatchNotice}${corePart}${platformPart}${visionPart}${patternsPart}`.trim();
}
