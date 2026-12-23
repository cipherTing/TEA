import { isIosPlatform, type TargetPlatform } from "./protocol/schemas.js";

export interface ApiReferencePort {
  hasJevService(): boolean;
}

/**
 * Compact top-level instructions returned during MCP initialization.
 * Strictly capped at <= 600 bytes and kept platform-neutral.
 */
export const SERVER_INSTRUCTIONS =
  "Mobile UI testing with persistent TS/JS programs. " +
  "Query local archives with `tea.map.*`, confirm scope, then bind a device with `preflight`. Run evidence includes `trace.jsonl`, `trees/` and `shots/`. " +
  "Read `tea_get_api_reference({})` before driving the device. " +
  "Use `tea_run_code` to observe, act and verify. Display selected results with `inspect`. Close the session with `landing`.";

function buildCoreSection(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const fgField = isIos ? "app" : "page";
  const visionTarget = visionConfigured ? " | FastFindResult" : "";
  const windowHeaderRule = isIos
    ? "`uiTree()` always emits `[window id=w... type=<app|system|...> layer=N bounds=[x1,y1][x2,y2]? focused? filtered?]` headers in descending Z-order."
    : "Multi-window or `windows`-filtered `uiTree()` dumps emit `[window id=w... type=<app|ime|system|...> layer=N bounds=[x1,y1][x2,y2]? focused? filtered?]` headers in descending Z-order.";
  const simKeyboardField =
    platform === "ios-simulator" ? " hardwareKeyboardConnected?: boolean | null;" : "";

  return `# TEA Runtime API Reference

## Observe, act and verify
- Reuse the current snapshot or read \`const snap = await tea.uiTree()\`. Use \`inspect(snap.tree)\` for structure or \`inspect(await tea.screenshot())\` for appearance.
- To follow the selected control as it moves, use \`await node.click()\`. To tap a fixed point, use \`await tea.click([x,y])\`. A node's bounds describe its position when observed.
- For a delayed control, use \`tea.waitFor\` with a condition specific to the intended state. The same label may still be on the previous screen.
- Dispatch confirms input was sent. Verify its effect before repeating uncertain input. TEA never silently retries, switches methods or rolls back. \`tea.typeText\` targets the focused input only.

## Worker Globals
- TS types erase. Top-level bindings persist until preflight, landing or a worker reset. No eval, new Function, import, export, enum, namespace or top-level return. Timers include setTimeout/clearTimeout.
- \`inspect(...values)\` emits selected text or attaches images. Trees and screenshots auto-save.

## UI Tree Objects
- Snapshots, windows and nodes share local queries. Search covers all roots in scope or the node's own subtree in pre-order DFS (self first). \`find\` and \`byRef\` return the first match. Use \`filter\` to check uniqueness. \`closest\` checks self then parents.
- \`node.ref\` is optional and can repeat. Nodes without one remain queryable. A missing or stale reference fails with \`stale_element\`. Recheck the intended target on a fresh tree.
- \`snap.filter(n => n.bounds?.contains([x,y]))\` lists every node covering a point, even if occluded.
- Consecutive \`uiTree()\` reads are at least 500ms apart. Successful actions except \`setClipboard\` reset the interval.
- \`snap.tree\` uses physical screenshot pixels, a \`[WxH rotation=R]\` header and depth prefix \`d<N>\`. \`includeInvisible: true\` adds invisible/off-screen nodes without refs.
- Default views include app windows, dialogs, keyboard and focused alerts. Use \`includeSystemUi: true\` for unfocused system bars.
- ${windowHeaderRule} Unknown window bounds are omitted (\`null\`). Empty bounds retain measured origins. Both reject gestures but may have usable children. \`windows: ["w..."]\` filters windows (focused system alerts stay expanded).
- \`after.diff(before)\` returns local +/- changes, \`[diff unchanged]\` or the full tree with a fallback reason.

## Core API (all \`tea.*\` methods are async)
\`\`\`ts
type ActionResult = { dispatched: true; detail?: string; warning?: string };
type ScreenshotHandle = { width: number; height: number; format: string; savedPath: string };
type Match = { matchText?: string; matchLabel?: string; matchType?: string; matchId?: string;
  matchMode?: "contains" | "exact" | "regex" }; // default "contains"
type Point = readonly [number, number]; // [x,y], px unless unit is "percent" (0..100)
type DragTarget = UiNode | string | Point${visionTarget}; // string = @ref
type Edges = { left: number; top: number; right: number; bottom: number };
type Rect = Edges & { unit?: "px" | "percent" };
type Bounds = Readonly<Edges & {
  width: number; height: number; center: Point | null;
  corners: readonly [Point, Point]; // [[left,top],[right,bottom]], right/bottom excluded
  point(offset: Point): Point | null; // center + [dx,dy], unclamped
  contains(p: Point): boolean;
}>; // empty: center and point() are null

// Available before preflight
tea.getCapabilities(): Promise<{
  platform: string | null; activeSession: boolean; helperReachable: boolean;
  runDir: string | null; visionConfigured: boolean; supportedKeys: string[];
  supportsAppEntry: boolean; supportsInputAppend: boolean; supportsElementRef: boolean;${simKeyboardField} methods: string[];
}>
tea.sleep(ms: number): Promise<{ sleptMs: number }> // abortable delay, integer 0..60000

// Apps
tea.closeApp(appId: string): Promise<ActionResult>
tea.openUrl(url: string): Promise<ActionResult>

// Observation
type UiNodeQuery = Match & { visible?: boolean };
type UiNodeMatcher = ((node: UiNode) => unknown) | UiNodeQuery; // synchronous, read-only predicates only
type Queryable = { find(m: UiNodeMatcher): UiNode | null; filter(m: UiNodeMatcher): UiNode[]; some(m: UiNodeMatcher): boolean; every(m: UiNodeMatcher): boolean; byRef(ref: string): UiNode | null };
type Press = { durationMs?: number /* 40..10000, omit for a normal tap */ };
type NodeClick = Press & { offset?: Point; timeoutMs?: number /* original target only, 0..500, default 0 */ };
type UiNode = Queryable & {
  readonly ref?: string; tag: string; depth: number; appId?: string;
  text?: string; label?: string; value?: string; id?: string; hint?: string;
  visible: boolean; invisible: boolean; offscreen: boolean; offscreenDirection?: string;
  clipped: boolean; clippedEdges: readonly string[]; disabled: boolean; checked: boolean;
  focused: boolean; selected: boolean; password: boolean; bounds: Bounds | null;
  readonly parent: UiNode | null; children: UiNode[]; readonly window: UiWindow | null;
  closest(m: UiNodeMatcher): UiNode | null;
  click(opts?: NodeClick): Promise<ActionResult>;
};
type UiWindow = Queryable & { id?: string; type: string; layer: number | null; bounds: Bounds | null; focused: boolean; filtered: boolean; roots: UiNode[] };
type UiTreeSnapshot = Queryable & {
  ${fgField}: string | null; tree: string; savedPath: string;
  readonly width: number | null; readonly height: number | null; readonly rotation?: number;
  readonly windows: UiWindow[]; readonly roots: UiNode[];
  diff(base: UiTreeSnapshot | string): string;
};
tea.uiTree(opts?: {
  includeSystemUi?: boolean; includeInvisible?: boolean; windows?: string[];
}): Promise<UiTreeSnapshot>
tea.waitFor(select: (snap: UiTreeSnapshot) => UiNode | null | undefined, opts: { timeoutMs: number /* integer 1..600000 */ }): Promise<UiNode | null>
tea.screenshot(): Promise<ScreenshotHandle>

// Actions
type PointClick = Press & { unit?: "px" | "percent"; description?: string;
  expectedWidth?: number; expectedHeight?: number }; // supply positive integer dimensions together or omit both
tea.click(point: Point, opts?: PointClick): Promise<ActionResult>
tea.setClipboard(text: string): Promise<ActionResult> // clipboard write only
// within: node resolves live, node.bounds stays fixed. Omit for full screen. Explicit undefined is invalid.
type Gesture =
  | { direction: "up" | "down" | "left" | "right"; /* finger movement ("up" reveals below) */
      within?: UiNode | string | Rect | Bounds; distance?: number /* 10..90, default 50 */; durationMs?: number }
  | { from: Point; to: Point; unit?: "px" | "percent"; durationMs?: number };
tea.scroll(opts: Gesture): Promise<ActionResult> // durationMs 50..2000, hold before lift
tea.swipe(opts: Gesture): Promise<ActionResult> // durationMs 50..1000, inertial flick
tea.drag(
  from: DragTarget,
  to: DragTarget,
  opts?: {
    unit?: "px" | "percent"; holdStartMs?: number /* 0..5000, default 400 */; durationMs?: number /* 50..3000, default 450 */; holdEndMs?: number /* 0..2000, default 150 */;
    fromOffset?: Point; toOffset?: Point;
  },
): Promise<ActionResult> // press-hold-move-hold-release

// App Map queries (work before preflight). Pass the returned project directory name to reuse it.
tea.map.overview(opts?: { workspaceRoot?: string; project?: string; root?: string; maxDepth?: number /* 1..8 */; includeAudit?: boolean }): Promise<{ initialized: boolean; multiple?: boolean; projects?: Array<{ project: string; project_dir: string; app_id?: string }>; report: string; project?: string; project_dir?: string; page_count?: number; feature_count?: number; domain_count?: number; audit_errors?: number; audit_warnings?: number }>
tea.map.inspect(opts: { workspaceRoot?: string; project?: string; node?: string; query?: string; route?: "page" | "layout" | "branch" | "modal" | "external"; kind?: "panel" | "section" | "overlay"; depth?: number /* 0..3 */; direction?: "in" | "out" | "both"; edgeTypes?: Array<"parent" | "nav" | "lateral" | "back" | "feature" | "domain" | "embed" | "index">; limit?: number /* 1..50 */ }): Promise<{ project: string; app_id?: string; report: string }> // supply node alone or query/route/kind (at least one, route excludes kind)
tea.map.route(opts: { workspaceRoot?: string; project?: string; from: string; to: string; maxHops?: number /* 1..12 */; alternatives?: number /* 1..3 */; exclude?: string[] /* existing pages other than from/to */ }): Promise<{ project: string; found?: boolean; already_at?: boolean; routes?: unknown[]; report: string }>
\`\`\`

### Matching & Offsets
- \`matchType\` matches the node tag. Snapshot \`matchMode: "regex"\` uses JS RegExp (flags \`is\`).
- Nonzero \`offset?: [dx, dy]\` shifts node taps from the live center. TEA checks screen bounds and occlusion there.
- \`await node.click({offset:[20,-10]})\` taps 20px right and 10px up. \`node.bounds?.point([20,-10])\` only computes a snapshot coordinate. Use \`await node.click({durationMs:800})\` to hold for 800 ms.
`;
}

function transientSignature(isIos: boolean): string {
  const kind = isIos ? '"notification"' : '"toast" | "notification"';
  const scope = isIos
    ? "System notification banners only."
    : "System toasts and notifications only.";
  return `// ${scope}
tea.waitTransient(opts: { matchText: string; matchMode?: "contains" | "exact" | "regex" /* [] () | ^ $ quantifiers, ASCII \\d \\w \\s */; timeoutMs?: number /* 100..5000, default 3000 */ }): Promise<{ matched: true; timedOut: false; kind: ${kind}; text: string; elapsedMs: number } | { matched: false; timedOut: true; elapsedMs: number }>`;
}

const ANDROID_PLATFORM_SECTION = `
## Platform Specification: Android (\`platform: "android"\`)
- **Identifiers & \`page\`**: \`appId\` = package name; \`matchType\` = widget class (e.g. \`"Button"\`); \`page\` = \`pkg/FullActivity\`. It is sampled separately and may differ during transitions. Inside \`waitFor\`, \`page\` is null. Extra \`uiTree()\` node fields: \`.clickable\`, \`.longClickable\`, \`.checkable\`, \`.focusable\`, \`.inputType\`.
- **\`typeText\` & paste**: \`ACTION_SET_TEXT\` replaces text (\`""\` clears). \`{ append: true }\` appends. For explicit paste, focus the field, then use \`tea.setClipboard(text)\` and \`tea.pressKey("paste")\`.
- **Diagnostics**: Crashes/ANRs write \`runs/<id>/logs/\` and emit \`<system-reminder>\`; manual touches emit \`user_interaction\`.

\`\`\`ts
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{ total: number; matched: number; query?: string; apps: Array<{ appId: string; name: string | null; entries?: string[] }> }>
tea.openApp(appId: string, opts?: { entry?: string }): Promise<ActionResult>
tea.typeText(text: string, opts?: { append?: boolean }): Promise<ActionResult>
tea.pressKey(key: "home" | "enter" | "backspace" | "paste" | "back" | "recents" | "notifications", opts?: { count?: number }): Promise<ActionResult>
${transientSignature(false)}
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
          "- **Simulator keyboard**: `(await tea.getCapabilities()).hardwareKeyboardConnected` reports the simulator hardware keyboard preference (device override, then global setting).",
        ]),
    '- `appId` is the bundle ID. `matchType` matches element types like `"Button"` or `"TextField"`.',
    "- `openApp(bundleId)` dispatches launch only. Check `(await tea.isAccessibilityReady(bundleId)).ready` before tree or node calls. Page content can load later.",
    "- Default taps may use the element's visible point. Nonzero offsets use the live center, which can round 1px differently from the snapshot. Same-window overlays can receive the tap.",
    '- `typeText` rejects `""` and `append`. Clear via the clear button or `tea.pressKey("backspace", { count })`. To paste explicitly, use `tea.setClipboard(text)`, show the field menu with `node.click({ durationMs: 800 })` and choose Paste.',
    "- Crash/Watchdog `.ips` reports appear in `runs/<id>/logs/` with a `<system-reminder>`.",
  ];
  return `
## Platform Specification: iOS (\`platform: "${platform}"\`)
${bullets.join("\n")}

\`\`\`ts
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{ total: number; matched: number; query?: string; apps: Array<{ appId: string; name: string | null }> }>
tea.openApp(appId: string): Promise<ActionResult>
tea.isAccessibilityReady(appId?: string): Promise<{ ready: boolean; app: string | null; elapsedMs?: number; remainingMs?: number; detail?: string }>
tea.typeText(text: string): Promise<ActionResult>
tea.pressKey(key: "home" | "enter" | "backspace", opts?: { count?: number }): Promise<ActionResult>
${transientSignature(true)}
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
- For custom-drawn or unlabeled controls, locate against a screenshot. Pass the full result to \`tea.drag\` or use the center for a tap.
- \`const found = await tea.fastFindByImage(shot, desc); if (found.ok && found.present && found.bounds?.center) await tea.click(found.bounds.center); else inspect(shot);\`
\`\`\`ts
tea.fastFindByImage(shot: ScreenshotHandle, target: string /* concise positive English */, opts?: { minPresenceProbability?: number /* 0.01..1.0, default 0.75 */ }): Promise<FastFindResult>
tea.fastFindByImage(opts: { shot: ScreenshotHandle; target?: string; targets?: Record<string, string | { target: string; minPresenceProbability?: number }> /* 1..8 parallel */; minPresenceProbability?: number }): Promise<FastFindResult | Record<string, FastFindResult>>
type FastFindResult =
  | { ok: true; kind: "locate"; present: boolean; presenceProbability: number; confidence?: number; bounds?: Bounds; box?: Edges; center?: { x: number; y: number }; expectedWidth?: number; expectedHeight?: number; description?: string }
  | { ok: false; kind: "locate"; refused: true; error: string };
\`\`\`
`;

const VISION_UNCONFIGURED_GUIDANCE = `
## Visual Localization (\`tea.fastFindByImage\` Not Configured)
- Not configured in this environment (fails with \`vision_not_configured\`); use \`uiTree()\`, \`inspect(await tea.screenshot())\`, and coordinates instead.
`;

const ORCHESTRATION = `
## Selecting and waiting
- \`waitFor\` runs a synchronous query on each fresh default tree. Return a node from that tree when ready, or null/undefined to keep waiting. Timeout returns null. Errors propagate. A match alone does not establish that a tap will reach the control.
- Bound repeated gestures. Check relevant content or geometry for progress. \`sleep\` only delays execution.

\`\`\`ts
// Select the action in one specific row. The destination is absent before the tap.
const before = await tea.uiTree(); // reuse a current snapshot if available
const title = "<title>";
const isRow = n => n.tag === "<row type>";
const titles = before.filter(n => n.text === title);
const row = titles.length === 1 ? titles[0].closest(isRow) : null;
const hits = row?.filter(n =>
  n.tag === "<control type>" && n.text === "<action>" && n.closest(isRow) === row
) ?? [];
if (hits.length === 1 && hits[0].ref && !hits[0].disabled) {
  await hits[0].click();
  // Match the title in its new context, even if the old row is still present.
  const ready = await tea.waitFor(s => {
    const matches = s.filter(n =>
      n.text === title && n.closest(p => p.id === "<destination id>")
    );
    return matches.length === 1 ? matches[0] : null;
  }, { timeoutMs: 3000 });
  if (ready) inspect(ready.text);
  else inspect("Timed out", (await tea.uiTree()).diff(before));
} else inspect(titles.length, hits.map(n => [n.text, n.disabled, n.bounds?.center]));
\`\`\`
`;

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
  return `${mismatchNotice}${corePart}${platformPart}${visionPart}${ORCHESTRATION}`.trim();
}
