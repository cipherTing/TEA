import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AnrReport,
  Connection,
  CrashReport,
  DeviceError,
  DeviceOp,
  DeviceProvider,
  EnvBaseline,
  PrepareResult,
  TargetPlatform,
  TransientWaitResult,
  UiSignals,
  WatchdogReport,
} from "../src/device/types.js";
import { JevService } from "../src/jev/service.js";
import { AppInfo } from "../src/reply.js";
import { TeaServer } from "../src/server.js";
import { SessionManager } from "../src/session.js";
import { createDirectToolHandlers, connectInMemoryMcpClient } from "./helpers/tea-tools.js";
import { simpleTimelineEvent, TimelineEvent } from "../src/timeline.js";
import { createSolidPng } from "./png-fixture.js";

async function makePngBytes(shade = 90): Promise<Buffer> {
  return createSolidPng(18, 16, shade, shade, shade);
}

interface MockDeviceHarness {
  provider: DeviceProvider;
  performs: Array<{ op: DeviceOp; body: Record<string, unknown> }>;
  launches: Array<{ pkg: string; entry?: string }>;
  openUrls: string[];
  pasteCalls: string[];
  pressKeyCalls: Array<{ key: string; count?: number }>;
  waitTransientCalls: Array<{ text: string; match_mode: string; timeout_ms: number }>;
  waitTransientResults: TransientWaitResult[];
  waitTransientIdx: number;
  pollSystemCalls: Array<{ baselinePage: string | null }>;
  pageCalls: number;
  treeCalls: number;
  readOrder: Array<"page" | "tree">;
  currentPage: string | null;
  pageSequence: Array<string | null>;
  pageIdx: number;
  trees: string[];
  treeIdx: number;
  findResults: string[];
  findIdx: number;
  shotShade: number;
  keyboardVisible: boolean | null;
  pendingCrashes: CrashReport[];
  pendingAnrs: AnrReport[];
  pendingWatchdogs: WatchdogReport[];
  pendingEvents: TimelineEvent[];
  pendingBufferedEvents: Array<{ hostEpochMs: number; detail: string }>;
  deviceNowOffsetMs: number;
  inputDetail: string;
  treeDelayMs: number;
  failNextTree: boolean;
  failNextShot: boolean;
  failNextWaitTransient: boolean;
  hangNextClick: boolean;
}

function createMockHarness(): MockDeviceHarness {
  const state: MockDeviceHarness = {
    provider: null as unknown as DeviceProvider,
    performs: [],
    launches: [],
    openUrls: [],
    pasteCalls: [],
    pressKeyCalls: [],
    waitTransientCalls: [],
    waitTransientResults: [
      { matched: true, timedOut: false, kind: "toast", text: "保存成功", elapsedMs: 64 },
    ],
    waitTransientIdx: 0,
    pollSystemCalls: [],
    pageCalls: 0,
    treeCalls: 0,
    readOrder: [],
    currentPage: "com.demo/.MainActivity",
    pageSequence: [],
    pageIdx: 0,
    trees: [
      '[1080x2400 rotation=0]\n- RecyclerView [0,100][1080,2200]\n  - TextView text="Welcome" clickable [40,120][400,220]',
    ],
    treeIdx: 0,
    findResults: ['[1080x2400 rotation=0]\n- TextView text="Target" clickable [40,400][300,500]'],
    findIdx: 0,
    shotShade: 90,
    keyboardVisible: false,
    pendingCrashes: [],
    pendingAnrs: [],
    pendingWatchdogs: [],
    pendingEvents: [],
    pendingBufferedEvents: [],
    deviceNowOffsetMs: 0,
    inputDetail: "set",
    treeDelayMs: 0,
    failNextTree: false,
    failNextShot: false,
    failNextWaitTransient: false,
    hangNextClick: false,
  };

  const mock: DeviceProvider = {
    platform: "android",
    capabilities: () => ({
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
    }),
    async prepare(requested?: string | null): Promise<PrepareResult> {
      return {
        connection: { serial: requested ?? "MOCK-01", token: "tok-1" },
        warnings: [],
      };
    },
    async deviceEpochMs(): Promise<number> {
      return Date.now() + state.deviceNowOffsetMs;
    },
    async page(): Promise<string | null> {
      state.pageCalls += 1;
      state.readOrder.push("page");
      if (state.pageSequence.length > 0) {
        const idx = Math.min(state.pageIdx, state.pageSequence.length - 1);
        if (state.pageIdx < state.pageSequence.length - 1) {
          state.pageIdx += 1;
        }
        state.currentPage = state.pageSequence[idx]!;
      }
      return state.currentPage;
    },
    async tree(): Promise<string> {
      state.treeCalls += 1;
      state.readOrder.push("tree");
      if (state.treeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, state.treeDelayMs));
      }
      if (state.failNextTree) {
        state.failNextTree = false;
        throw DeviceError.command("mock tree failure");
      }
      const idx = Math.min(state.treeIdx, state.trees.length - 1);
      if (state.trees.length > 1 && state.treeIdx < state.trees.length - 1) {
        state.treeIdx += 1;
      }
      return state.trees[idx]!;
    },
    async shot() {
      if (state.failNextShot) {
        state.failNextShot = false;
        throw DeviceError.command("mock shot failure");
      }
      const bytes = await makePngBytes(state.shotShade);
      return {
        bytes,
        meta: { width: 1080, height: 2400, format: "png" },
      };
    },
    async apps(): Promise<AppInfo[]> {
      return [
        { appId: "com.demo", name: "DemoApp" },
        { appId: "com.other", name: "OtherApp", entries: ["com.other/.A", "com.other/.B"] },
      ];
    },
    async launch(_c: Connection, pkg: string, entry?: string): Promise<string> {
      state.launches.push({ pkg, entry });
      state.currentPage = `${pkg}/.EntryActivity`;
      return state.currentPage;
    },
    async stop(): Promise<void> {},
    async openUrl(_c: Connection, url: string): Promise<string> {
      const trimmed = url.trim();
      state.openUrls.push(trimmed);
      return trimmed;
    },
    async setClipboard(_c: Connection, text: string): Promise<string> {
      state.pasteCalls.push(text);
      return `clipboard set (${text.length} chars)`;
    },
    async pressKey(_c: Connection, key: string, count?: number): Promise<string> {
      state.pressKeyCalls.push(count !== undefined ? { key, count } : { key });
      return count && count > 1 ? `key ${key} x${count}` : `key ${key}`;
    },
    async waitTransient(
      _c: Connection,
      body: { text: string; match_mode: string; timeout_ms: number },
    ): Promise<TransientWaitResult> {
      state.waitTransientCalls.push(body);
      if (state.failNextWaitTransient) {
        state.failNextWaitTransient = false;
        throw DeviceError.command("mock waitTransient failure");
      }
      const idx = Math.min(state.waitTransientIdx, state.waitTransientResults.length - 1);
      if (state.waitTransientResults.length > 1 && state.waitTransientIdx < state.waitTransientResults.length - 1) {
        state.waitTransientIdx += 1;
      }
      return state.waitTransientResults[idx]!;
    },
    async perform(_c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string> {
      state.performs.push({ op, body });
      if ((op === "click_element" || op === "click_screen") && state.hangNextClick) {
        state.hangNextClick = false;
        await new Promise<void>((resolve) => setTimeout(resolve, 4000).unref());
      }
      if (op === "find_elements") {
        const idx = Math.min(state.findIdx, state.findResults.length - 1);
        if (state.findResults.length > 1 && state.findIdx < state.findResults.length - 1) {
          state.findIdx += 1;
        }
        const res = state.findResults[idx]!;
        if (res.startsWith("__ERR__:")) {
          throw DeviceError.command(res.slice("__ERR__:".length));
        }
        return res;
      }
      if (op === "type_text") {
        return JSON.stringify({ ok: true, detail: state.inputDetail });
      }
      return JSON.stringify({ ok: true, detail: "ok" });
    },
    async pollCrashes() {
      const reports = state.pendingCrashes.splice(0, state.pendingCrashes.length);
      return {
        reports,
        maxEpochMs: reports.length > 0 ? reports[reports.length - 1]!.timestampMs : null,
      };
    },
    async pollSystemEvents(
      _c: Connection,
      _sinceMs: number,
      _tracked: ReadonlySet<string>,
      baselinePage: string | null,
      envBaseline: EnvBaseline,
    ) {
      state.pollSystemCalls.push({ baselinePage });
      const events = state.pendingEvents.splice(0, state.pendingEvents.length);
      const anrs = state.pendingAnrs.splice(0, state.pendingAnrs.length);
      const watchdogs = state.pendingWatchdogs.splice(0, state.pendingWatchdogs.length);
      return {
        events,
        anrs,
        watchdogs,
        maxEpochMs: events.length > 0 ? events[events.length - 1]!.epochMs : null,
        updatedEnv: envBaseline,
        discoveredPackages: [],
      };
    },
    drainBufferedEvents(_c: Connection, toDeviceEpochMs: (hostEpochMs: number) => number) {
      const items = state.pendingBufferedEvents.splice(0, state.pendingBufferedEvents.length);
      return items.map((item) =>
        simpleTimelineEvent(toDeviceEpochMs(item.hostEpochMs), "user_interaction", item.detail),
      );
    },
    async uiSignals(): Promise<UiSignals> {
      return {
        nowEpochMs: Date.now() + state.deviceNowOffsetMs,
        keyboardVisible: state.keyboardVisible,
        events: [],
      };
    },
  };

  state.provider = mock;
  return state;
}

function textOf(res: { content?: unknown }): string {
  const blocks = (res.content ?? []) as Array<{ type: string; text?: string }>;
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

function extractPreflightPaths(res: { content?: unknown }) {
  const txt = textOf(res);
  const runDir = txt.match(/^Run directory: (.+)$/m)?.[1]?.trim() ?? "";
  const traceFile = txt.match(/^Trace log: (.+)$/m)?.[1]?.trim() ?? "";
  const shotsDir = txt.match(/^Screenshots directory: (.+)$/m)?.[1]?.trim() ?? "";
  const treesDir = txt.match(/^UI trees directory: (.+)$/m)?.[1]?.trim() ?? "";
  const logsDir = txt.match(/^Logs directory: (.+)$/m)?.[1]?.trim() ?? "";
  return { runDir, traceFile, shotsDir, treesDir, logsDir };
}

function createMockJev(visionCalls: string[]) {
  return {
    config: {
      provider: "typesafe",
      apiKey: "mock-secret-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      timeoutMs: 30_000,
      longContext: true,
    },
    async locate(
      req: {
        shot: { ref: string; width: number; height: number; bytes: Uint8Array };
        targets: Record<string, { target: string; minPresenceProbability?: number }>;
      },
      _signal?: AbortSignal,
    ) {
      const keys = Object.keys(req.targets);
      visionCalls.push(`locate:${keys.length}:${req.shot.ref}`);
      const width = req.shot.width;
      const height = req.shot.height;
      const out: Record<string, unknown> = {};
      for (const [k, spec] of Object.entries(req.targets)) {
        if (spec.target === "MISSING") {
          out[k] = {
            ok: true,
            kind: "locate",
            present: false,
            presenceProbability: 0.12,
            expectedWidth: width,
            expectedHeight: height,
            description: spec.target,
          };
          continue;
        }
        if (spec.target === "REFUSED") {
          out[k] = {
            ok: false,
            kind: "locate",
            refused: true,
            error: "Question refused by upstream.",
          };
          continue;
        }
        out[k] = {
          ok: true,
          kind: "locate",
          present: true,
          presenceProbability: 0.96,
          confidence: 0.92,
          box: {
            left: Math.round(0.4 * width),
            top: Math.round(0.4 * height),
            right: Math.round(0.6 * width),
            bottom: Math.round(0.6 * height),
          },
          center: { x: Math.round(0.5 * width), y: Math.round(0.5 * height) },
          expectedWidth: width,
          expectedHeight: height,
          description: spec.target,
        };
      }
      return out;
    },
  } as unknown as JevService;
}

function createValidMapWorkspace(tmp: string): void {
  const proj = path.join(tmp, "projects/demo");
  fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
  fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
  fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
  fs.writeFileSync(
    path.join(proj, "index.md"),
    "---\nname: Demo\napp_id: com.demo\n---\n# Demo\n- [[pages/主页]]\n",
  );
  fs.writeFileSync(
    path.join(proj, "pages/主页.md"),
    "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 主页\n## 参考截图\n![[screenshots/home.png]]\n## UI 示意\n<div>home</div>\n## 页面功能\n- f\n## 页面跳转\n- 无\n",
  );
}

describe("TeaKernel & isolated persistent REPL runtime", () => {
  it("persists bindings across calls, allows const redeclaration, isolates secrets, and retains progress on errors", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-persist-"));
    const prevSecret = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = "super-secret-value-should-not-leak";
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // Offline before preflight: map + capabilities work
      createValidMapWorkspace(tmp);
      const r0 = await tools.get("tea_run_code")!({
        description: "Set offline var and check capabilities",
        code: `
          const cachedTag: string = "offline-preserved";
          const caps = await tea.getCapabilities();
          inspect(caps.activeSession);
        `,
      });
      expect(r0.isError).toBe(false);
      expect("structuredContent" in r0).toBe(false);
      expect(textOf(r0)).toMatch(/^status: ok \(\d+\.\ds\)\n\ntimeline:/);
      expect(textOf(r0)).toContain("inspect               false");
      // getCapabilities is excluded from timeline
      expect(textOf(r0)).not.toContain("getCapabilities");

      // Calling tea_get_api_reference before preflight requires `platform`, and succeeds when provided
      const refMissingOffline = await tools.get("tea_get_api_reference")!({});
      expect(refMissingOffline.isError).toBe(true);
      expect(textOf(refMissingOffline)).toContain("[invalid_argument]");
      const refBeforePre = await tools.get("tea_get_api_reference")!({ platform: "android" });
      expect(refBeforePre.isError).not.toBe(true);
      expect("structuredContent" in refBeforePre).toBe(false);
      expect(textOf(refBeforePre)).toContain("# TEA Runtime API Reference");
      expect(textOf(refBeforePre)).toContain("tea.fastFindByImage");

      // preflight with no unclosed prior session keeps offline REPL vars and stays compact (does NOT embed full API manual)
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Test persistence",
        workspace_root: tmp,
      });
      expect(pre.isError).not.toBe(true);
      expect("structuredContent" in pre).toBe(false);
      const pre1Paths = extractPreflightPaths(pre);
      expect(pre1Paths.traceFile).toMatch(/^runs\/.*\/trace\.jsonl$/);
      expect(pre1Paths.shotsDir).toMatch(/^runs\/.*\/shots$/);
      expect(pre1Paths.treesDir).toMatch(/^runs\/.*\/trees$/);
      const pre1TraceRel = pre1Paths.traceFile;
      const preText = textOf(pre);
      expect(preText).not.toContain("# TEA Runtime API Reference");
      expect(preText).not.toContain("Replaced unclosed prior session");
      expect(preText).not.toContain("/tmp");

      // Inside active session, tea_get_api_reference also works and logs trace
      const refActive = await tools.get("tea_get_api_reference")!({});
      expect(refActive.isError).not.toBe(true);
      expect(textOf(refActive)).toContain("tea.uiTree");

      const r1 = await tools.get("tea_run_code")!({
        description: "Reuse offline var and capture tree",
        code: `
          const { page, tree, savedPath } = await tea.uiTree();
          const hasTag = cachedTag === "offline-preserved";
          function fmt(s: string): string { return s.toUpperCase(); }
          inspect({ hasTag, page, hasSavedPath: Boolean(savedPath), len: fmt("ok").length });
        `,
      });
      expect(r1.isError).toBe(false);
      expect(textOf(r1)).toContain("hasTag: true");
      expect(textOf(r1)).toContain("hasSavedPath: true");
      expect(textOf(r1)).toContain("0001-uitree.txt");

      // Re-declare `const` + partial survival on error + sandbox isolation
      const r2 = await tools.get("tea_run_code")!({
        description: "Test partial persistence before error and sandbox env",
        code: `
          const page = "redeclared-page";
          const envIsolated = typeof process === "undefined" && typeof require === "undefined";
          inspect("before-throw", envIsolated);
          throw new Error("mid-script-failure");
        `,
      });
      expect(r2.isError).toBe(true);
      const r2Text = textOf(r2);
      expect(r2Text).toContain("mid-script-failure");
      expect(r2Text).toContain("before-throw true");

      const r3 = await tools.get("tea_run_code")!({
        description: "Verify bindings assigned before throw survived and eval is blocked",
        code: `
          let evalBlocked = false;
          try { eval("1+1"); } catch (e) { evalBlocked = true; }
          inspect({ page, envIsolated, evalBlocked, formatted: fmt("hi") });
        `,
      });
      expect(r3.isError).toBe(false);
      const r3Out = textOf(r3);
      expect(r3Out).toContain("page: 'redeclared-page'");
      expect(r3Out).toContain("envIsolated: true");
      expect(r3Out).toContain("evalBlocked: true");
      expect(r3Out).toContain("formatted: 'HI'");

      // Replacing an unclosed session resets REPL, emits reminder, and preserves prior run trace with session_end(replaced)
      const pre2 = await tools.get("preflight")!({
        platform: "android",
        goal: "Replace session",
        workspace_root: tmp,
      });
      expect(pre2.isError).not.toBe(true);
      const pre2Text = textOf(pre2);
      expect(pre2Text.match(/Replaced unclosed prior session/g) ?? []).toHaveLength(1);
      expect(pre2Text).toContain("<system-reminder>");
      expect(pre2Text.indexOf("Replaced unclosed prior session")).toBeGreaterThan(
        pre2Text.indexOf("<system-reminder>"),
      );
      expect(pre2Text).not.toContain("cleaned its tmp/");
      const priorTraceEntries = fs
        .readFileSync(path.join(tmp, pre1TraceRel), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(priorTraceEntries[0]?.type).toBe("session_start");
      const replacedEnd = priorTraceEntries.at(-1) as Record<string, unknown>;
      expect(replacedEnd).toMatchObject({ type: "session_end", reason: "replaced" });
      expect(replacedEnd.timeline_events).toBeUndefined();
      expect(replacedEnd.crashes).toBeUndefined();
      expect(replacedEnd.anrs).toBeUndefined();

      const r4 = await tools.get("tea_run_code")!({
        description: "Confirm prior bindings cleared on session replacement",
        code: `inspect(typeof page);`,
      });
      expect(r4.isError).toBe(false);
      expect(textOf(r4)).toContain("inspect               undefined");

      // Reject import / top-level return / enum
      const badEnum = await tools.get("tea_run_code")!({
        description: "Reject enum",
        code: `enum Color { Red }`,
      });
      expect(badEnum.isError).toBe(true);
      expect((badEnum.content[0] as { text: string }).text).toContain("enum");

      const badRet = await tools.get("tea_run_code")!({
        description: "Reject top level return",
        code: `if (true) return;`,
      });
      expect(badRet.isError).toBe(true);
      expect((badRet.content[0] as { text: string }).text).toContain("top-level return");
    } finally {
      await server.dispose();
      if (prevSecret === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevSecret;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles screenshot inspect without duplicate base64, timeout SIGKILL, decoupled landing teardown, reminders, and single-dispatch actions", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-kernel-"));
    const visionCalls: string[] = [];
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
      jevService: createMockJev(visionCalls),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const preMain = await tools.get("preflight")!({
        platform: "android",
        goal: "Full kernel checks",
        workspace_root: tmp,
      });
      const mainPaths = extractPreflightPaths(preMain);
      const mainRunRel = mainPaths.runDir;
      const mainShotsDir = path.join(tmp, mainPaths.shotsDir);
      const mainTreesDir = path.join(tmp, mainPaths.treesDir);
      const mainTraceFile = path.join(tmp, mainPaths.traceFile);

      // Option A: pure uiTree leaves shots/ empty and saves tree to trees/; every tea.screenshot() auto-saves to shots/
      const treesOnly = await tools.get("tea_run_code")!({
        description: "Verify observation uiTree creates tree file and no shots",
        code: `const snapOnly = await tea.uiTree(); inspect(Boolean(snapOnly.page), snapOnly.savedPath);`,
      });
      expect(treesOnly.isError).toBe(false);
      expect(fs.readdirSync(mainShotsDir)).toHaveLength(0);
      expect(fs.readdirSync(mainTreesDir)).toHaveLength(1);
      const savedTreeAbs = path.join(mainTreesDir, "0001-uitree.txt");
      expect(fs.readFileSync(savedTreeAbs, "utf8")).toBe(harness.trees[0]);
      expect(textOf(treesOnly)).toContain(`${mainRunRel}/trees/0001-uitree.txt (3 lines)`);
      expect(textOf(treesOnly)).not.toContain("delayed");

      // 1. Direct AND nested inspect(shot) attach interleaved pixels with per-run dedupe & full runs/ paths;
      //    consecutive uiTree calls auto-delay >= 500ms, label uiTree throttle in timeline, and emit reminder!
      const shotRes = await tools.get("tea_run_code")!({
        description: "Take screenshots and test direct + nested inspect + dedupe + uiTree auto-delay",
        code: `
          const t1 = await tea.uiTree();
          const t2 = await tea.uiTree();
          const saved = await tea.screenshot();
          const live = await tea.screenshot();
          inspect("direct", live, live);
          inspect("nested", { nestedShot: saved, arr: [saved, live] }, t1.page === t2.page);
        `,
      });
      expect(shotRes.isError).toBe(false);
      expect("structuredContent" in shotRes).toBe(false);
      expect(fs.readdirSync(mainShotsDir)).toHaveLength(2);
      expect(fs.readdirSync(mainTreesDir)).toHaveLength(3);
      // Both `live` (image 1) and `saved` (image 2) attached once each, interleaved at their inspect lines,
      // followed by the trailing <system-reminder> text block for uiTree throttling!
      const imageBlocks1 = shotRes.content.filter((c) => c.type === "image");
      expect(imageBlocks1).toHaveLength(2);
      expect(shotRes.content.map((c) => c.type)).toEqual(["text", "image", "text", "image", "text"]);
      const shotText1 = textOf(shotRes);
      expect(shotText1).toContain(`[image 1: ${mainRunRel}/shots/0002-screenshot.png]`);
      expect(shotText1).toContain(`[image 2: ${mainRunRel}/shots/0001-screenshot.png]`);
      expect(shotText1).toContain(`${mainRunRel}/trees/0003-uitree.txt`);
      expect(shotText1).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(shotText1).toContain("<system-reminder>");
      expect(shotText1).toContain("minimum interval 500ms");
      expect(shotText1).toContain(`screenshot            ${mainRunRel}/shots/0001-screenshot.png (1080x2400)`);
      expect(shotText1).not.toContain("attached_images:");
      expect(shotText1).not.toContain("inspected:");
      expect(shotText1).not.toContain("iVBOR"); // no raw base64 in text block
      // treesOnly polled once + four observation calls in shotRes polled device events only ONCE at finalizeRun
      expect(harness.pollSystemCalls).toHaveLength(2);

      // 1b. Cross-turn inspect(saved) reloads Turn-1 screenshot from Session.issuedShots on disk!
      //     CUA WeakMap identity: real handle is frozen & hides __teaImageId; forged plain objects are printed as plain JS objects (0 images);
      //     deleted-on-disk real handles degrade gracefully to [image unavailable: ...] without throwing!
      const crossTurnInspect = await tools.get("tea_run_code")!({
        description: "Inspect Turn-1 handle across turns plus forged plain object ignored",
        code: `
          const ephemeralForDelete = await tea.screenshot();
          inspect(
            saved,
            { __teaImageId: "forged-handle-xyz" },
            { ...saved },
            Object.isFrozen(saved),
            "__teaImageId" in saved,
          );
        `,
      });
      expect(crossTurnInspect.isError).toBe(false);
      expect(crossTurnInspect.content.filter((c) => c.type === "image")).toHaveLength(1);
      const crossText = textOf(crossTurnInspect);
      expect(crossText).toContain(`[image 1: ${mainRunRel}/shots/0001-screenshot.png]`);
      expect(crossText).toContain("{ __teaImageId: 'forged-handle-xyz' }");
      expect(crossText).toContain("true false");

      // Delete the third shot on disk and inspect it -> graceful [image unavailable: ...] without crashing
      const thirdShotPath = path.join(mainShotsDir, "0003-screenshot.png");
      expect(fs.existsSync(thirdShotPath)).toBe(true);
      fs.unlinkSync(thirdShotPath);
      const deletedShotInspect = await tools.get("tea_run_code")!({
        description: "Inspect shot whose disk file was removed",
        code: `inspect(ephemeralForDelete);`,
      });
      expect(deletedShotInspect.isError).toBe(false);
      expect(deletedShotInspect.content.filter((c) => c.type === "image")).toHaveLength(0);
      expect(textOf(deletedShotInspect)).toContain(`[image unavailable: ${mainRunRel}/shots/0003-screenshot.png`);

      // 2. click (selector + coordinate tuple + coordinate object + locate result), cross-turn fastFindByImage, anti-forgery, typeText + unified timeline
      const pollsBeforeAct = harness.pollSystemCalls.length;
      const actRes = await tools.get("tea_run_code")!({
        description: "Click selector/coords/locate and run cross-turn fastFindByImage",
        code: `
          const cRes = await tea.click({ matchText: "Welcome" });
          const coordRes = await tea.click([200, 500], { description: "Join button" });
          const coordObjRes = await tea.click({ x: 50, y: 50, unit: "percent", longPress: true });
          const afterShot = await tea.screenshot();
          const quickBtn = await tea.fastFindByImage(saved, "the Send button");
          const batchRes = await tea.fastFindByImage({
            shot: afterShot,
            targets: {
              sendBtn: "the Send button",
              missingBtn: "MISSING",
              refusedBtn: "REFUSED",
            },
          });
          const vRes = await tea.click(batchRes.sendBtn);
          const vHoldRes = await tea.click(quickBtn, { longPress: true });
          let missingClickCode = "";
          try {
            await tea.click(batchRes.missingBtn);
          } catch (e) {
            missingClickCode = (e as { code?: string }).code ?? "";
          }
          let refusedClickCode = "";
          try {
            await tea.click(batchRes.refusedBtn);
          } catch (e) {
            refusedClickCode = (e as { code?: string }).code ?? "";
          }
          let forgedCode = "";
          try {
            await tea.fastFindByImage(
              { __teaImageId: "forged-id", savedPath: "/etc/passwd", width: 100, height: 100, format: "png", page: null },
              "Send button",
            );
          } catch (e) {
            forgedCode = (e as { code?: string }).code ?? "";
          }
          const iRes = await tea.typeText("hello");
          const iClearRes = await tea.typeText("");
          const iAppendRes = await tea.typeText(" world", { append: true });
          const iObjRes = await tea.typeText({ text: "obj", append: false });
          inspect({
            cDispatched: cRes.dispatched,
            coordDispatched: coordRes.dispatched,
            coordObjDispatched: coordObjRes.dispatched,
            vDispatched: vRes.dispatched,
            vHoldDispatched: vHoldRes.dispatched,
            quickCenter: quickBtn.center,
            missingClickCode,
            refusedClickCode,
            forgedCode,
            inputDispatched: iRes.dispatched && iClearRes.dispatched && iAppendRes.dispatched && iObjRes.dispatched,
            hasExtraFields: "inputMethod" in iRes || "executionPath" in iRes,
            hasLegacyInputText: "inputText" in tea,
            hasReadTimeline: "readTimeline" in tea,
          });
        `,
      });
      expect(actRes.isError).toBe(false);
      const actText = textOf(actRes);
      expect(actText).toContain("cDispatched: true");
      expect(actText).toContain("coordDispatched: true");
      expect(actText).toContain("coordObjDispatched: true");
      expect(actText).toContain("vDispatched: true");
      expect(actText).toContain("vHoldDispatched: true");
      expect(actText).toContain("missingClickCode: 'vision_target_not_found'");
      expect(actText).toContain("refusedClickCode: 'vision_target_not_found'");
      expect(actText).toContain("forgedCode: 'invalid_argument'");
      expect(actText).toContain("inputDispatched: true");
      expect(actText).toContain("hasExtraFields: false");
      expect(actText).toContain("hasLegacyInputText: false");
      expect(actText).toContain("hasReadTimeline: false");
      const typeTextCalls = harness.performs.filter((p) => p.op === "type_text");
      expect(typeTextCalls.map((p) => p.body)).toEqual([
        { text: "hello", append: false },
        { text: "", append: false },
        { text: " world", append: true },
        { text: "obj", append: false },
      ]);

      const clickScreenCalls = harness.performs.filter((p) => p.op === "click_screen");
      expect(clickScreenCalls.length).toBeGreaterThanOrEqual(4);
      expect(clickScreenCalls[0]?.body).toMatchObject({
        x: 200,
        y: 500,
        description: "Join button",
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[1]?.body).toMatchObject({
        x: 50,
        y: 50,
        unit: "percent",
        duration_ms: 700,
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[2]?.body).toMatchObject({
        x: 540,
        y: 1200,
        description: "the Send button",
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[3]?.body).toMatchObject({
        x: 540,
        y: 1200,
        duration_ms: 700,
        description: "the Send button",
        expected_width: 1080,
        expected_height: 2400,
      });
      // finalizeRun polls once; unified timeline includes action ok/duration & fastFindByImage summaries
      expect(harness.pollSystemCalls.length - pollsBeforeAct).toBe(1);
      expect(actText).toMatch(/>>> click\(text="Welcome"\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/>>> click\(200,500\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/>>> longPress\(50,50%\)\s+ok \d+\.\ds/);
      expect(actText).toContain("fastFindByImage       present (540,1200)");
      expect(actText).toContain("fastFindByImage       sendBtn=(540,1200), missingBtn=absent, refusedBtn=refused");

      // 2b. Multi-tree read during page change preserves baselinePage -> page_changed appears in run timeline
      harness.currentPage = "com.demo/.LoginActivity";
      const navRes = await tools.get("tea_run_code")!({
        description: "Observe multi-tree across navigation without dropping page_changed",
        code: `
          const tA = await tea.uiTree();
          const tB = await tea.uiTree();
          inspect(tA.page, tB.page);
        `,
      });
      expect(navRes.isError).toBe(false);
      const navText = textOf(navRes);
      expect(navText).toContain("page_changed");
      expect(navText).toContain(".MainActivity -> .LoginActivity");

      // 3. Unified tea.swipe: fullscreen directional (x=60%, adaptive duration), within rect, within selector, explicit drag, legacy arg rejection
      harness.performs.length = 0;
      harness.findResults = ['[1080x2400 rotation=0]\n- RecyclerView id="carousel" [0,300][1080,620]'];
      harness.findIdx = 0;
      const swipeTestRes = await tools.get("tea_run_code")!({
        description: "Test unified tea.swipe modes and adaptive duration",
        code: `
          await tea.swipe({ direction: "up" }); // 1080x2400 -> x=648, y1=1800, y2=600, dist=1200 -> 900ms
          await tea.swipe({ direction: "left", within: { matchId: "carousel" }, distance: 70 }); // y=460, x1=918, x2=162, dist=756 -> 800ms
          await tea.swipe({ direction: "down", within: { left: 10, top: 20, right: 90, bottom: 50, unit: "percent" }, distance: 50 }); // box [108,480][972,1200], x=626, span=360, cy=840 -> y1=660, y2=1020 -> 550ms
          await tea.swipe({ from: [100, 500], to: [100, 300] }); // dist=200 -> 350ms
          await tea.swipe({ from: [50, 80], to: [50, 20], unit: "percent", durationMs: 1200 }); // 540,1920 -> 540,480
          let legacyCode = "";
          try {
            await tea.swipe({ direction: "up", distancePct: 0.5 } as unknown as { direction: "up" });
          } catch (e) {
            legacyCode = (e as { code?: string }).code ?? "";
          }
          inspect({ legacyCode });
        `,
      });
      expect(swipeTestRes.isError).toBe(false);
      expect(textOf(swipeTestRes)).toContain("legacyCode: 'invalid_argument'");
      const swipeCalls = harness.performs.filter((p) => p.op === "swipe");
      expect(swipeCalls).toHaveLength(5);
      expect(swipeCalls[0]?.body).toEqual({ x1: 648, y1: 1800, x2: 648, y2: 600, duration: 900 });
      expect(swipeCalls[1]?.body).toEqual({ x1: 918, y1: 460, x2: 162, y2: 460, duration: 800 });
      expect(swipeCalls[2]?.body).toEqual({ x1: 626, y1: 660, x2: 626, y2: 1020, duration: 550 });
      expect(swipeCalls[3]?.body).toEqual({ x1: 100, y1: 500, x2: 100, y2: 300, duration: 350 });
      expect(swipeCalls[4]?.body).toEqual({ x1: 540, y1: 1920, x2: 540, y2: 480, duration: 1200 });

      // 3b. Objective multi-window headers parse without overlay or throttle reminder when unthrottled
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now() - 1000;
      harness.trees = [
        '[1080x2400 rotation=0]\n[window type=app layer=7 bounds=[120,1400][960,2100] focused]\n- FrameLayout [120,1400][960,2100]\n  - TextView text="Share" clickable [160,1500][400,1600]\n[window type=app layer=1 bounds=[0,0][1080,2400]]\n- FrameLayout [0,0][1080,2400]\n  - TextView text="Behind" [0,0][200,100]',
      ];
      harness.treeIdx = 0;
      const multiWinRes = await tools.get("tea_run_code")!({
        description: "Observe objective window headers without overlay reminder",
        code: `const snap = await tea.uiTree(); inspect(parseTree(snap).windows.length);`,
      });
      expect(multiWinRes.isError).toBe(false);
      const multiWinText = textOf(multiWinRes);
      expect(multiWinText).toContain("inspect               2");
      expect(multiWinText).not.toContain("<system-reminder>");
      expect(multiWinText).not.toContain("partial overlay window");

      // Restore normal tree
      harness.trees = [
        '[1080x2400 rotation=0]\n- RecyclerView [0,100][1080,2200]\n  - TextView text="Welcome" clickable [40,120][400,220]',
      ];
      harness.treeIdx = 0;

      // 4. Console output surfaces identically to inspect; <system-reminder> only fires for Crash/ANR/REPL cleared (NO keyboard reminder)
      harness.keyboardVisible = true;
      harness.pendingCrashes.push({
        timestampMs: Date.now(),
        app: "com.demo",
        pid: 999,
        summary: "NullPointerException",
        stack: ["at com.demo.Foo.bar(Foo.java:10)"],
        preCrashLogs: [],
      });

      const remRes = await tools.get("tea_run_code")!({
        description: "Trigger crash reminder via device click and surface console output",
        code: `
          const stableVar = "still-alive";
          const res = await tea.click({ matchText: "Welcome" });
          console.log("debug value only", res.dispatched);
          console.warn("careful now");
          console.error("err detail");
        `,
      });
      expect(remRes.isError).toBe(false);
      const remText = textOf(remRes);
      expect(remText).toContain("inspect               debug value only true");
      expect(remText).toContain("inspect               careful now");
      expect(remText).toContain("inspect               err detail");
      expect(remText).not.toContain("[warn]");
      expect(remText).not.toContain("[error]");
      expect(remText).toContain("<system-reminder>");
      expect(remText).toContain("Crash detected");
      expect(remText).not.toContain("On-screen keyboard is currently visible");
      expect(remText).not.toContain("console.*");
      expect(remText).not.toContain("ui_unsettled");

      // Restore calm harness
      harness.keyboardVisible = false;

      // 5. Hard timeout kills worker, preserves prior streamed inspect output + image, and clears REPL state
      const timeoutRes = await tools.get("tea_run_code")!({
        description: "Trigger execution timeout after streamed inspect",
        timeout_ms: 250,
        code: `
          inspect("before-timeout-clue", saved);
          await new Promise<void>((r) => setTimeout(r, 2000));
          inspect("never");
        `,
      });
      expect(timeoutRes.isError).toBe(true);
      const toText = textOf(timeoutRes);
      expect(toText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(toText).toContain("timed out");
      expect(toText).toContain("before-timeout-clue");
      expect(toText).toContain(`[image 1: ${mainRunRel}/shots/0001-screenshot.png]`);
      expect(timeoutRes.content.filter((c) => c.type === "image")).toHaveLength(1);
      expect(toText).toContain("cleared");

      const postTimeout = await tools.get("tea_run_code")!({
        description: "Verify variable cleared after timeout",
        code: `inspect(typeof stableVar);`,
      });
      expect(postTimeout.isError).toBe(false);
      expect(textOf(postTimeout)).toContain("inspect               undefined");

      // 6. Exercise tool/transpile/wait/map trace events and verify decoupled landing closes session cleanly
      // without invoking check_notes.py (even when result.md is not written yet), retains trace/shots/logs, and resets REPL
      createValidMapWorkspace(tmp);
      const mainRunAbs = path.join(tmp, mainRunRel);
      const mainRunId = path.posix.basename(mainRunRel);
      const preMainText = textOf(preMain);
      expect(preMainText).toContain(`run_id: ${mainRunId}`);
      expect(preMainText).toMatch(/started_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);

      const refMid = await tools.get("tea_get_api_reference")!({});
      expect(refMid.isError).not.toBe(true);

      const resetMid = await tools.get("tea_reset")!({});
      expect(resetMid.isError).not.toBe(true);

      const transpileErr = await tools.get("tea_run_code")!({
        description: "Trigger transpile error for trace verification",
        code: `import x from "y";`,
      });
      expect(transpileErr.isError).toBe(true);

      harness.findResults = ['[1080x2400 rotation=0]\n- TextView text="Welcome" clickable [40,400][300,500]'];
      harness.findIdx = 0;

      const fullTraceBatch = await tools.get("tea_run_code")!({
        description: "Exercise remaining action, observe, vision, and map methods",
        code: `
          const beforeLanding = "cleared-on-landing";
          await tea.getCapabilities();
          await tea.listApps({ query: "Demo" });
          await tea.findElements({ matchText: "Welcome" });
          await tea.setClipboard("trace clip");
          await tea.swipe({ direction: "up" });
          await tea.swipe({ from: [100, 800], to: [100, 300] });
          await tea.pressKey("enter");
          const traceShot = await tea.screenshot();
          await tea.fastFindByImage(traceShot, "Search icon");
          await new Promise<void>((r) => setTimeout(r, 10));
          await tea.map.overview({ workspaceRoot: ${JSON.stringify(tmp)} });
          await tea.map.inspect({ workspaceRoot: ${JSON.stringify(tmp)}, node: "pages/主页" });
          await tea.map.route({ workspaceRoot: ${JSON.stringify(tmp)}, from: "pages/主页", to: "pages/主页" });
          inspect("all-categories-done", beforeLanding);
        `,
      });
      expect(fullTraceBatch.isError).toBe(false);
      const fullTraceText = textOf(fullTraceBatch);
      // Excluded calls do not clutter timeline; device calls do
      expect(fullTraceText).not.toContain("getCapabilities");
      expect(fullTraceText).not.toContain("listApps");
      expect(fullTraceText).not.toContain("map.overview");
      expect(fullTraceText).not.toContain("map.inspect");
      expect(fullTraceText).not.toContain("map.route");
      expect(fullTraceText).toContain("findElements");
      expect(fullTraceText).toContain("1 matched");

      const okLand = await tools.get("landing")!({
        reason: "completed",
        note: "Session finished cleanly (masked 139****5678)",
      });
      expect(okLand.isError).not.toBe(true);
      expect("structuredContent" in okLand).toBe(false);
      expect(server.sessions.getActive()).toBeNull();
      const landText = textOf(okLand);
      expect(landText).toContain("status: closed");
      expect(landText).toContain(`run_id: ${mainRunId}`);
      expect(landText).toMatch(/started_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);
      expect(landText).toMatch(/ended_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);
      expect(landText).toMatch(/duration_s: \d+(?:\.\d+)?/);
      expect(landText).toContain("goal: Full kernel checks");
      expect(landText).toContain(`run_dir: ${mainRunRel}`);
      expect(landText).toContain(`trace_file: ${mainRunRel}/trace.jsonl`);
      expect(landText).toContain(`shots_dir: ${mainRunRel}/shots`);
      expect(landText).toContain(`trees_dir: ${mainRunRel}/trees`);
      expect(landText).toContain(`logs_dir: ${mainRunRel}/logs`);
      expect(landText).toContain("<system-reminder>");
      expect(landText).toContain("TEA Skill");
      expect(landText).toContain(`${mainRunRel}/result.md is not present yet`);
      expect(landText).not.toContain("check_notes.py");

      // Verify run directory retention after landing (no tmp/ folder, trace.jsonl + shots/ + trees/ + logs/ preserved)
      const mainLogsDir = path.join(mainRunAbs, "logs");
      expect(fs.existsSync(path.join(mainRunAbs, "tmp"))).toBe(false);
      expect(fs.existsSync(mainTraceFile)).toBe(true);
      expect(fs.existsSync(mainShotsDir)).toBe(true);
      expect(fs.existsSync(mainTreesDir)).toBe(true);
      expect(fs.existsSync(mainLogsDir)).toBe(true);
      // Only explicit screenshot() calls produced shots (1 of 5 was unlinked in test):
      // shotRes(2) + crossTurnInspect(1, unlinked) + actRes(1) + fullTraceBatch(1) -> 4 files on disk
      expect(fs.readdirSync(mainShotsDir)).toHaveLength(4);

      const traceRows = fs
        .readFileSync(mainTraceFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(traceRows.map((r) => r.seq)).toEqual(traceRows.map((_, i) => i + 1));
      const traceTypes = new Set(traceRows.map((r) => r.type));
      for (const expectedType of [
        "session_start",
        "run_code_start",
        "action",
        "observe",
        "vision",
        "map",
        "event",
        "run_code_end",
        "tool",
        "session_end",
      ]) {
        expect(traceTypes.has(expectedType), `missing trace type ${expectedType}`).toBe(true);
      }
      expect(traceRows.some((r) => r.type === "event" && r.kind === "crash" && r.log === "logs/crash-0001.log")).toBe(true);
      expect(traceRows.some((r) => r.type === "tool" && r.op === "tea_get_api_reference")).toBe(true);
      expect(traceRows.some((r) => r.type === "tool" && r.op === "tea_reset")).toBe(true);
      const clearedRunEnd = traceRows.find(
        (r) => r.type === "run_code_end" && r.repl_state === "cleared",
      ) as Record<string, unknown> | undefined;
      expect(clearedRunEnd).toBeDefined();
      expect(
        traceRows.some(
          (r) =>
            Number(r.seq) > Number(clearedRunEnd!.seq) &&
            r.run_code_id === clearedRunEnd!.run_code_id,
        ),
      ).toBe(false);
      expect(traceRows.some((r) => r.type === "run_code_end" && typeof r.run_code_id === "number" && r.ok === false)).toBe(true);
      const sessionEndRow = traceRows.at(-1) as Record<string, unknown>;
      expect(sessionEndRow).toMatchObject({ type: "session_end", reason: "completed" });
      expect(sessionEndRow.timeline_events).toBeUndefined();
      expect(sessionEndRow.crashes).toBeUndefined();
      expect(sessionEndRow.anrs).toBeUndefined();

      const afterLanding = await tools.get("tea_run_code")!({
        description: "Confirm REPL cleared after landing",
        code: `inspect(typeof beforeLanding);`,
      });
      expect(afterLanding.isError).toBe(false);
      expect(textOf(afterLanding)).toContain("inspect               undefined");

      // tea_get_api_reference remains available after landing when platform is provided
      const refAfterLanding = await tools.get("tea_get_api_reference")!({ platform: "android" });
      expect(refAfterLanding.isError).not.toBe(true);
      expect(textOf(refAfterLanding)).toContain("# TEA Runtime API Reference");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces v2.2 contracts: global parseTree/setTimeout, openUrl/paste/pressKey, and null page propagation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-v22-"));
    const harness = createMockHarness();
    const visionCalls: string[] = [];
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
      jevService: createMockJev(visionCalls),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify v2.2 DSH-aligned kernel contracts",
        workspace_root: tmp,
      });

      // 1. Capabilities expose fastFindByImage/swipe/openUrl/paste/pressKey and exclude removed legacy methods;
      //    global parseTree works synchronously and parent is non-enumerable
      const parseAndCaps = await tools.get("tea_run_code")!({
        description: "Verify capabilities and global parseTree inside tea_run_code",
        code: `
          const caps = await tea.getCapabilities();
          const raw = await tea.uiTree();
          const parsedFromResult = parseTree(raw);
          const parsedFromStr = parseTree(raw.tree);
          const welcome = parsedFromResult.find((n) => n.text === "Welcome");
          inspect({
            hasFastFindByImage: caps.methods.includes("fastFindByImage"),
            hasFast: caps.methods.includes("fast"),
            hasSwipeTo: caps.methods.includes("swipeTo"),
            hasScrollUntilVisible: caps.methods.includes("scrollUntilVisible"),
            hasOpenUrl: caps.methods.includes("openUrl"),
            hasSetClipboard: caps.methods.includes("setClipboard"),
            hasPaste: caps.methods.includes("paste"),
            hasPressKey: caps.methods.includes("pressKey"),
            hasBackgroundApp: caps.methods.includes("backgroundApp"),
            hasEraseText: caps.methods.includes("eraseText"),
            hasTeaParseTreeMethod: caps.methods.includes("parseTree"),
            teaParseTreeType: typeof (tea as unknown as { parseTree?: unknown }).parseTree,
            width: parsedFromResult.width,
            height: parsedFromResult.height,
            strRoots: parsedFromStr.roots.length,
            welcomeDepth: welcome?.depth,
            parentTag: welcome?.parent?.tag,
            clickable: welcome?.clickable,
            center: welcome?.bounds?.center,
          });
          inspect(parsedFromResult);
        `,
      });
      expect(parseAndCaps.isError).toBe(false);
      const parseCapsText = textOf(parseAndCaps);
      expect(parseCapsText).toContain("hasFastFindByImage: true");
      expect(parseCapsText).toContain("hasFast: false");
      expect(parseCapsText).toContain("hasSwipeTo: false");
      expect(parseCapsText).toContain("hasScrollUntilVisible: false");
      expect(parseCapsText).toContain("hasOpenUrl: true");
      expect(parseCapsText).toContain("hasSetClipboard: true");
      expect(parseCapsText).toContain("hasPaste: false");
      expect(parseCapsText).toContain("hasPressKey: true");
      expect(parseCapsText).toContain("hasBackgroundApp: false");
      expect(parseCapsText).toContain("hasEraseText: false");
      expect(parseCapsText).toContain("hasTeaParseTreeMethod: false");
      expect(parseCapsText).toContain("teaParseTreeType: 'undefined'");
      expect(parseCapsText).toContain("width: 1080");
      expect(parseCapsText).toContain("welcomeDepth: 1");
      expect(parseCapsText).toContain("parentTag: 'RecyclerView'");
      expect(parseCapsText).toContain("clickable: true");
      expect(parseCapsText).not.toContain("[Circular]");

      // 2. findElements and JS swipe-poll loop do NOT call provider.page() on repeat reads
      harness.findResults = [
        '[1080x2400 rotation=0]\n- TextView text="Target" clickable [40,400][300,500]',
      ];
      harness.findIdx = 0;
      const pageCallsBeforeNoopOps = harness.pageCalls;
      const noPageRes = await tools.get("tea_run_code")!({
        description: "Verify findElements and swipe avoid extra page() calls",
        code: `
          const fe = await tea.findElements({ matchText: "Target" });
          await tea.swipe({ direction: "up", distance: 40 });
          inspect({ fePage: fe.page, count: fe.count });
        `,
      });
      expect(noPageRes.isError).toBe(false);
      expect(harness.pageCalls).toBe(pageCallsBeforeNoopOps);
      expect(textOf(noPageRes)).toContain("fePage: 'com.demo/.MainActivity'");

      // 3. Multi-read condition loop with uiTree() auto-spaces >= 500ms and never pollutes event baseline
      harness.trees = [
        '[1080x2400 rotation=0]\n- TextView text="Loading" [0,0][100,100]',
        '[1080x2400 rotation=0]\n- TextView text="Done" [0,0][100,100]',
      ];
      harness.treeIdx = 0;
      const loopRes = await tools.get("tea_run_code")!({
        description: "Verify uiTree condition loop auto-spaces and finds target",
        code: `
          let snap = await tea.uiTree();
          for (let i = 0; i < 3 && !snap.tree.includes("Done"); i += 1) {
            snap = await tea.uiTree();
          }
          const doneNode = parseTree(snap).find((n) => n.text === "Done");
          inspect({ found: Boolean(doneNode), page: snap.page });
        `,
      });
      expect(loopRes.isError).toBe(false);
      expect(textOf(loopRes)).toContain("found: true");
      expect(textOf(loopRes)).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(textOf(loopRes)).toContain("<system-reminder>");
      expect(textOf(loopRes)).toContain("minimum interval 500ms");

      // 4. Verify removed methods are no longer exposed on tea.*
      const capsRes = await tools.get("tea_run_code")!({
        description: "Check tea.* capabilities omit removed legacy methods",
        code: `const c = await tea.getCapabilities(); inspect({ methods: c.methods, hasWT: "waitForText" in tea, hasWD: "waitForDelay" in tea, hasSUV: "scrollUntilVisible" in tea, hasST: "swipeTo" in tea, hasFast: "fast" in tea, hasRT: "readTimeline" in tea });`,
      });
      expect(capsRes.isError).toBe(false);
      const capsText = textOf(capsRes);
      expect(capsText).toContain("hasWT: false");
      expect(capsText).toContain("hasWD: false");
      expect(capsText).toContain("hasSUV: false");
      expect(capsText).toContain("hasST: false");
      expect(capsText).toContain("hasFast: false");
      expect(capsText).toContain("hasRT: false");

      // 5. openUrl, setClipboard, pressKey (including Android "paste"), and JS background/resume composition with setTimeout
      const opsRes = await tools.get("tea_run_code")!({
        description: "Run openUrl, setClipboard, pressKey, and JS background/resume composition",
        code: `
          const u1 = await tea.openUrl("https://example.com/home");
          const u2 = await tea.openUrl({ url: "myapp://profile/42" });
          const p1 = await tea.setClipboard("hello world");
          const p2 = await tea.setClipboard({ text: "second" });
          const kPaste = await tea.pressKey("paste");
          const kHome = await tea.pressKey("home");
          await new Promise<void>((r) => setTimeout(r, 15));
          const kDel = await tea.pressKey("backspace", { count: 3 });
          const reopened = await tea.openApp("com.demo");
          inspect({ u1, u2, p1, p2, kPaste, kHome, kDel, reopened });
        `,
      });
      expect(opsRes.isError).toBe(false);
      expect(harness.openUrls).toEqual(["https://example.com/home", "myapp://profile/42"]);
      expect(harness.pasteCalls).toEqual(["hello world", "second"]);
      expect(harness.pressKeyCalls).toEqual([
        { key: "paste", count: 1 },
        { key: "home", count: 1 },
        { key: "backspace", count: 3 },
      ]);
      const opsOut = textOf(opsRes);
      expect(opsOut).toContain("detail: 'opened: https://example.com/home'");
      expect(opsOut).toContain("detail: 'clipboard set (11 chars)'");
      expect(opsOut).toContain("detail: 'key paste'");
      expect(opsOut).toContain("detail: 'key backspace x3'");
      expect(opsOut).toContain("dispatched: true");
      expect(opsOut).not.toContain("executionPath");
      expect(opsOut).not.toContain("inputMethod");
      expect(opsOut).not.toContain("resumedPackage");

      // 6. Null page propagates cleanly across uiTree, capabilities, screenshot, and fastFindByImage
      harness.currentPage = null;
      harness.trees = ['[1080x2400 rotation=0]\n- TextView text="SystemBlank" [0,0][100,100]'];
      harness.treeIdx = 0;
      const nullPageRes = await tools.get("tea_run_code")!({
        description: "Verify null page propagation across observations and fastFindByImage",
        code: `
          const tNull = await tea.uiTree();
          const capsNull = await tea.getCapabilities();
          const shotNull = await tea.screenshot();
          const foundNull = await tea.fastFindByImage(shotNull, "blank button");
          inspect({ tPage: tNull.page, capsPage: capsNull.currentPage, shotPage: shotNull.page, foundPresent: foundNull.present });
          inspect(shotNull);
        `,
      });
      expect(nullPageRes.isError).toBe(false);
      const nullOut = textOf(nullPageRes);
      expect(nullOut).toContain("tPage: null");
      expect(nullOut).toContain("capsPage: null");
      expect(nullOut).toContain("shotPage: null");
      expect(nullOut).toContain("foundPresent: true");
      expect(nullOut).toMatch(/\[image 1: runs\/[^/]+\/shots\/0001-screenshot\.png\]/);
      expect(nullPageRes.content.filter((c) => c.type === "image")).toHaveLength(1);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("aborts timed-out host loops immediately, prevents cross-session trace bleed, and reports unified vision_not_configured", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-abort-vis-"));
    const prevJev = {
      JEV_PROVIDER: process.env.JEV_PROVIDER,
      JEV_API_KEY: process.env.JEV_API_KEY,
      JEV_BASE_URL: process.env.JEV_BASE_URL,
      JEV_MODEL: process.env.JEV_MODEL,
    };
    delete process.env.JEV_PROVIDER;
    delete process.env.JEV_API_KEY;
    delete process.env.JEV_BASE_URL;
    delete process.env.JEV_MODEL;

    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. tea.fastFindByImage fails cleanly with vision_not_configured without leaking JEV_* names
      const preA = await tools.get("preflight")!({
        platform: "android",
        goal: "Check vision_not_configured and timeout abort",
        workspace_root: tmp,
      });
      expect(preA.isError).not.toBe(true);
      const traceRelA = extractPreflightPaths(preA).traceFile;

      const visionErrRes = await tools.get("tea_run_code")!({
        description: "Verify tea.fastFindByImage throws vision_not_configured",
        code: `
          const s = await tea.screenshot();
          let caught: { code?: string; message: string } | null = null;
          try {
            await tea.fastFindByImage(s, "Ready button");
          } catch (e) {
            const err = e as Error & { code?: string };
            caught = { code: err.code, message: err.message };
          }
          inspect(caught);
        `,
      });
      expect(visionErrRes.isError).toBe(false);
      const visionText = textOf(visionErrRes);
      expect(visionText).toContain("code: 'vision_not_configured'");
      expect(visionText).toContain("[vision_not_configured]");
      expect(visionText).not.toMatch(/JEV|Jev/);

      // 2. Timeout cancels JS setTimeout promptly; immediate session replacement suffers zero bleed
      const t0 = Date.now();
      const timedWaitDelay = await tools.get("tea_run_code")!({
        description: "Timed-out JS sleep must abort promptly",
        timeout_ms: 150,
        code: `await new Promise<void>((r) => setTimeout(r, 5000));`,
      });
      expect(timedWaitDelay.isError).toBe(true);
      expect(Date.now() - t0).toBeLessThan(3500);

      const preB = await tools.get("preflight")!({
        platform: "android",
        goal: "Fresh session B must stay clean",
        workspace_root: tmp,
      });
      const traceRelB = extractPreflightPaths(preB).traceFile;
      await tools.get("tea_run_code")!({
        description: "Run one quick call in session B",
        code: `inspect(await tea.getCapabilities());`,
      });
      await new Promise((r) => setTimeout(r, 80));

      const rowsA = fs
        .readFileSync(path.join(tmp, traceRelA), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rowsA.filter((r) => r.error_code === "vision_not_configured")).toHaveLength(1);
      expect(rowsA.at(-1)).toMatchObject({ type: "session_end", reason: "replaced" });
      expect(rowsA.some((r) => r.type === "wait")).toBe(false);

      const rowsB = fs
        .readFileSync(path.join(tmp, traceRelB), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rowsB.some((r) => r.op === "waitForDelay" || r.op === "waitForText")).toBe(false);

      const landB = await tools.get("landing")!({
        reason: "completed",
        note: "Clean session B",
      });
      expect(landB.isError).not.toBe(true);
      expect(textOf(landB)).toContain("goal: Fresh session B must stay clean");
    } finally {
      await server.dispose();
      for (const [k, v] of Object.entries(prevJev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces strict camelCase options, unknown-key rejection, and uniform error codes across all tea.* APIs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-plan-a-"));
    const harness = createMockHarness();
    const fakeJev = {
      locate: async () => ({
        target: {
          ok: true as const,
          kind: "locate" as const,
          present: true,
          presenceProbability: 0.99,
          center: { x: 100, y: 100 },
        },
      }),
    } as unknown as JevService;
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
      jevService: fakeJev,
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify strict camelCase and unknown-option contract",
        workspace_root: tmp,
      });
      expect(pre.isError, textOf(pre)).not.toBe(true);

      const res = await tools.get("tea_run_code")!({
        description: "Verify unknown-option and strict validation rejection across tea.*",
        code: `
          const shot = await tea.screenshot();
          const cases: Array<[string, () => Promise<unknown>]> = [
            ["listApps_snake", () => tea.listApps({ include_system_apps: true } as any)],
            ["openApp_alias", () => tea.openApp({ pkg: "com.demo" } as any)],
            ["openApp_retired_package", () => tea.openApp({ package: "com.demo" } as any)],
            ["openApp_empty", () => tea.openApp("")],
            ["closeApp_alias", () => tea.closeApp({ package: "com.demo" } as any)],
            ["openUrl_empty", () => tea.openUrl("")],
            ["uiTree_snake", () => tea.uiTree({ include_system_ui: true } as any)],
            ["findElements_empty", () => tea.findElements({} as any)],
            ["findElements_snake", () => tea.findElements({ match_text: "OK" } as any)],
            ["findElements_retired_class", () => tea.findElements({ matchClass: "Button" } as any)],
            ["screenshot_unknown", () => (tea.screenshot as any)({ window: 1 })],
            ["click_snake", () => tea.click({ match_text: "OK" } as any)],
            ["click_retired_contentDesc", () => tea.click({ matchContentDesc: "x" } as any)],
            ["click_coord_typo", () => tea.click([10, 20], { duration_ms: 500 } as any)],
            ["typeText_legacy_value", () => tea.typeText({ value: "hi" } as any)],
            ["typeText_selector_matchText", () => tea.typeText({ text: "hi", matchText: "Search" } as any)],
            ["typeText_selector_matchId", () => tea.typeText({ text: "hi", matchId: "et_msg" } as any)],
            ["typeText_selector_anchorText", () => tea.typeText({ text: "hi", anchorText: "Name" } as any)],
            ["typeText_selector_matchIndex", () => tea.typeText({ text: "hi", matchIndex: 0 } as any)],
            ["typeText_selector_matchMode", () => tea.typeText({ text: "hi", matchMode: "exact" } as any)],
            ["typeText_includeSystemUi", () => tea.typeText({ text: "hi", includeSystemUi: true } as any)],
            ["typeText_timeoutMs", () => tea.typeText({ text: "hi", timeoutMs: 1500 } as any)],
            ["typeText_bad_text", () => tea.typeText({ text: 123 } as any)],
            ["typeText_obj_second_arg", () => (tea.typeText as any)({ text: "hi" }, { append: true })],
            ["setClipboard_alias", () => tea.setClipboard({ value: "hi" } as any)],
            ["setClipboard_empty", () => tea.setClipboard("")],
            ["swipe_fromX", () => tea.swipe({ fromX: 10, fromY: 20, toX: 10, toY: 5 } as any)],
            ["swipe_distancePct", () => tea.swipe({ direction: "up", distancePct: 0.5 } as any)],
            ["swipe_unknown", () => tea.swipe({ direction: "up", speed: "fast" } as any)],
            ["pressKey_alias", () => tea.pressKey({ key_pressed: "back" } as any)],
            ["pressKey_bad", () => tea.pressKey("invalid_key" as any)],
            ["fastFind_snake", () => tea.fastFindByImage(shot, "btn", { min_presence_probability: 0.8 } as any)],
            ["fastFind_unknown", () => tea.fastFindByImage({ shot, target: "btn", badKey: 1 } as any)],
            ["map_overview_snake", () => tea.map.overview({ workspace_root: ${JSON.stringify(tmp)} } as any)],
            ["map_inspect_snake", () => tea.map.inspect({ edge_types: ["nav"] } as any)],
            ["map_route_snake", () => tea.map.route({ from: "a", to: "b", max_hops: 3 } as any)],
          ];
          const results: Record<string, { code: string; hasAllowed: boolean }> = {};
          for (const [name, fn] of cases) {
            try {
              await fn();
              results[name] = { code: "DID_NOT_THROW", hasAllowed: false };
            } catch (err) {
              const e = err as Error & { code?: string };
              results[name] = {
                code: e.code ?? "NO_CODE",
                hasAllowed: e.message.includes("Allowed keys:"),
              };
            }
          }
          inspect(JSON.stringify(results));
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const text = textOf(res);
      const jsonMatch = /inspect\s+(\{.*\})/.exec(text);
      expect(jsonMatch).toBeTruthy();
      const results = JSON.parse(jsonMatch![1]!) as Record<string, { code: string; hasAllowed: boolean }>;

      expect(results.findElements_empty).toEqual({ code: "invalid_selector", hasAllowed: false });
      for (const [name, entry] of Object.entries(results)) {
        if (name === "findElements_empty") continue;
        expect(entry.code, `expected invalid_argument for ${name}`).toBe("invalid_argument");
      }
      for (const unknownCase of [
        "listApps_snake",
        "openApp_alias",
        "openApp_retired_package",
        "closeApp_alias",
        "uiTree_snake",
        "findElements_snake",
        "findElements_retired_class",
        "screenshot_unknown",
        "click_snake",
        "click_retired_contentDesc",
        "click_coord_typo",
        "typeText_legacy_value",
        "typeText_selector_matchText",
        "typeText_selector_matchId",
        "typeText_selector_anchorText",
        "typeText_selector_matchIndex",
        "typeText_selector_matchMode",
        "typeText_includeSystemUi",
        "typeText_timeoutMs",
        "setClipboard_alias",
        "swipe_fromX",
        "swipe_distancePct",
        "swipe_unknown",
        "pressKey_alias",
        "fastFind_snake",
        "fastFind_unknown",
        "map_overview_snake",
        "map_inspect_snake",
        "map_route_snake",
      ]) {
        expect(results[unknownCase]?.hasAllowed, `expected Allowed keys hint for ${unknownCase}`).toBe(true);
      }

      const land = await tools.get("landing")!({ reason: "completed", note: "Plan A verified" });
      expect(land.isError).not.toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports event-driven tea.waitTransient branching, portable regex translation, strict validation, and implicit-wait guidance", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-wait-transient-"));
    const harness = createMockHarness();
    harness.waitTransientResults = [
      { matched: true, timedOut: false, kind: "toast", text: "已保存 3 条", elapsedMs: 48 },
      { matched: false, timedOut: true, elapsedMs: 1200 },
    ];
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);
    const mcpConn = await connectInMemoryMcpClient(server);

    try {
      const apiRef = await tools.get("tea_get_api_reference")!({ platform: "android" });
      const apiRefText = textOf(apiRef);
      expect(apiRefText).toContain("tea.waitTransient(");
      expect(apiRefText).toContain("defaults to `0ms` with no retry, extendable up to `500ms` via `timeoutMs`");
      expect(apiRefText).toContain("type ActionResult = { dispatched: true; detail?: string; warning?: string };");
      expect(apiRefText).toContain("type ScreenshotHandle = {");
      expect(apiRefText).toContain("savedPath: string;");
      expect(apiRefText).not.toContain("type TimelineItem = {");
      expect(apiRefText).not.toContain("tea.readTimeline");
      const listed = await mcpConn.client.listTools();
      const runCodeTool = listed.tools.find((t) => t.name === "tea_run_code");
      expect(runCodeTool?.description).toContain("tea_get_api_reference");
      expect((runCodeTool?.description ?? "").length).toBeLessThanOrEqual(500);
      const refTool = listed.tools.find((t) => t.name === "tea_get_api_reference");
      expect(refTool?.description).toContain("complete `tea.*` runtime API reference");

      // Offline map.overview error must guide camelCase workspaceRoot (never workspace_root)
      const missingWsRes = await tools.get("tea_run_code")!({
        description: "Verify offline map.overview error suggests camelCase workspaceRoot",
        code: `await tea.map.overview();`,
      });
      expect(missingWsRes.isError).toBe(true);
      expect(textOf(missingWsRes)).toContain("workspaceRoot");
      expect(textOf(missingWsRes)).not.toContain("workspace_root");

      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify tea.waitTransient matched/timedOut branching and validation",
        workspace_root: tmp,
      });
      expect(pre.isError).not.toBe(true);
      const { traceFile } = extractPreflightPaths(pre);

      // When provider.tree() returns plain string (Android v0.1.1 fallback), uiTree() calls tree() first and falls back to page()
      harness.readOrder.length = 0;
      const orderRes = await tools.get("tea_run_code")!({
        description: "Verify uiTree calls tree first and falls back to page when tree omits page",
        code: `const s = await tea.uiTree(); inspect(s.page);`,
      });
      expect(orderRes.isError).toBe(false);
      expect(harness.readOrder.slice(0, 2)).toEqual(["tree", "page"]);

      const res = await tools.get("tea_run_code")!({
        description: "Test waitTransient hit, timeout branch, and input guards",
        code: `
          const caps = await tea.getCapabilities();
          const hit = await tea.waitTransient({ matchText: "已保存\\\\s+\\\\d+\\\\s+条", matchMode: "regex", timeoutMs: 2500 });
          const miss = await tea.waitTransient({ matchText: "绝不出现", matchMode: "exact", timeoutMs: 1200 });
          const errors: Record<string, string> = {};
          const badCases: Array<[string, () => Promise<unknown>]> = [
            ["unknown_key", () => tea.waitTransient({ matchText: "ok", intervalMs: 100 } as any)],
            ["timeout_too_high", () => tea.waitTransient({ matchText: "ok", timeoutMs: 6000 })],
            ["timeout_too_low", () => tea.waitTransient({ matchText: "ok", timeoutMs: 50 })],
            ["empty_text", () => tea.waitTransient({ matchText: "   " })],
            ["bad_mode", () => tea.waitTransient({ matchText: "ok", matchMode: "fuzzy" as any })],
            ["bad_regex", () => tea.waitTransient({ matchText: "(?=lookahead)", matchMode: "regex" })],
          ];
          for (const [name, fn] of badCases) {
            try {
              await fn();
              errors[name] = "DID_NOT_THROW";
            } catch (err) {
              errors[name] = (err as Error & { code?: string }).code ?? "NO_CODE";
            }
          }
          inspect({ hasMethod: caps.methods.includes("waitTransient"), hit, miss, errors });
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const out = textOf(res);
      expect(out).toContain("hasMethod: true");
      expect(out).toContain("matched: true");
      expect(out).toContain("timedOut: false");
      expect(out).toContain("kind: 'toast'");
      expect(out).toContain("text: '已保存 3 条'");
      expect(out).toContain("matched: false");
      expect(out).toContain("timedOut: true");
      expect(out).toContain("unknown_key: 'invalid_argument'");
      expect(out).toContain("timeout_too_high: 'invalid_argument'");
      expect(out).toContain("timeout_too_low: 'invalid_argument'");
      expect(out).toContain("empty_text: 'invalid_selector'");
      expect(out).toContain("bad_mode: 'invalid_selector'");
      expect(out).toContain("bad_regex: 'invalid_selector'");
      expect(out).toContain('waitTransient         matched toast "已保存 3 条"');
      expect(out).toContain("waitTransient         timed out");

      // portablePattern translates \s and \d to portable ASCII classes
      expect(harness.waitTransientCalls).toEqual([
        {
          text: "已保存[ \\t\\r\\n\\f\\x0B]+[0-9]+[ \\t\\r\\n\\f\\x0B]+条",
          match_mode: "regex",
          timeout_ms: 2500,
        },
        {
          text: "绝不出现",
          match_mode: "exact",
          timeout_ms: 1200,
        },
      ]);

      const traceLines = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        traceLines.some(
          (row) =>
            row.type === "observe" &&
            row.op === "waitTransient" &&
            row.ok === true &&
            (row.result as Record<string, unknown>)?.matched === true &&
            (row.result as Record<string, unknown>)?.timedOut === false,
        ),
      ).toBe(true);
      expect(
        traceLines.some(
          (row) =>
            row.type === "observe" &&
            row.op === "waitTransient" &&
            row.ok === true &&
            (row.result as Record<string, unknown>)?.matched === false &&
            (row.result as Record<string, unknown>)?.timedOut === true,
        ),
      ).toBe(true);

      const land = await tools.get("landing")!({ reason: "completed", note: "waitTransient verified" });
      expect(land.isError).not.toBe(true);
    } finally {
      await mcpConn.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("formats util.inspect objects (undefined/Map/Set/multi-line), interleaves nested Map/Set images, records uiTree 500ms delay in trace, and filters page window_changed while keeping dialogs and notifications", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-cua-align-"));
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify CUA-aligned inspect, 1s uiTree auto-delay, and window_changed filter",
        workspace_root: tmp,
      });
      const { runDir, traceFile } = extractPreflightPaths(pre);

      const now = Date.now();
      harness.pendingEvents.push(
        {
          epochMs: now + 10,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/.MainActivity",
          pid: null,
          detail: 'com.demo.MainActivity ("DemoApp")',
        },
        {
          epochMs: now + 20,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/com.demo.views.ConfirmDialog",
          pid: null,
          detail: 'com.demo.views.ConfirmDialog ("Confirm?")',
        },
        {
          epochMs: now + 30,
          kind: "notification",
          pkg: "com.third.vpn",
          component: null,
          pid: null,
          detail: '[com.third.vpn] "Updated"',
        },
      );

      const tStart = Date.now();
      const res = await tools.get("tea_run_code")!({
        description: "Check util.inspect, nested Map/Set images, 1s uiTree delay, and timeline events",
        code: `
          const t1 = await tea.uiTree();
          const t2 = await tea.uiTree();
          const s1 = await tea.screenshot();
          const s2 = await tea.screenshot();
          inspect({
            missing: undefined,
            multi: "line1\\nline2\\n" + "x".repeat(80),
            mapVal: new Map([["first", s1]]),
            setVal: new Set([s2]),
            errVal: new Error("nested-err"),
          });
          await tea.click({ matchText: "Welcome" });
        `,
      });
      const elapsedMs = Date.now() - tStart;
      expect(res.isError, textOf(res)).toBe(false);
      // Real 500ms spacing enforced between t1 return and t2 start
      expect(elapsedMs).toBeGreaterThanOrEqual(450);

      // Interleaved blocks: [text(up to inspect), image1, image2, text(click + device events + reminder)]
      expect(res.content.map((c) => c.type)).toEqual(["text", "image", "image", "text"]);
      const fullText = textOf(res);
      expect(fullText).toMatch(/^status: ok \(\d+\.\ds\)\n\ntimeline:/);
      expect(fullText).toContain("missing: undefined");
      expect(fullText).toContain("Map(1)");
      expect(fullText).toContain("Set(1)");
      expect(fullText).toContain("Error: nested-err");
      expect(fullText).toContain(`[image 1: ${runDir}/shots/0001-screenshot.png]`);
      expect(fullText).toContain(`[image 2: ${runDir}/shots/0002-screenshot.png]`);
      expect(fullText).toContain(`${runDir}/trees/0001-uitree.txt`);
      expect(fullText).toContain(`${runDir}/trees/0002-uitree.txt`);
      expect(fullText).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(fullText).toContain("<system-reminder>");
      expect(fullText).toMatch(/uiTree\(\) was throttled \(minimum interval 500ms, waited \d+ms\)/);
      expect(fullText).not.toContain('com.demo.MainActivity ("DemoApp")');
      expect(fullText).toContain('com.demo.views.ConfirmDialog ("Confirm?")');
      expect(fullText).toContain('[com.third.vpn] "Updated"');

      // trace.jsonl records delayed_ms at top level (not duplicated in result) and tree file path
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const uiTreeRows = traceRows.filter((r) => r.op === "uiTree");
      expect(uiTreeRows).toHaveLength(2);
      expect(uiTreeRows[0]?.tree).toBe("trees/0001-uitree.txt");
      expect(uiTreeRows[0]?.delayed_ms).toBeUndefined();
      expect(uiTreeRows[1]?.tree).toBe("trees/0002-uitree.txt");
      expect(Number(uiTreeRows[1]?.delayed_ms)).toBeGreaterThan(0);
      expect((uiTreeRows[1]?.result as Record<string, unknown> | undefined)?.delayed_ms).toBeUndefined();
      // Filtered page window_changed MUST still be preserved in trace.jsonl
      const traceWindowEvents = traceRows.filter(
        (r) => r.type === "event" && r.kind === "window_changed",
      );
      expect(traceWindowEvents.some((r) => String(r.detail).includes("MainActivity"))).toBe(true);
      expect(traceWindowEvents.some((r) => String(r.detail).includes("ConfirmDialog"))).toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("covers all 8 actions, all 5 observation errors, JS error names, idle worker crash reminder, ANR reminder, CUA util.inspect unlimited depth/array/string/circular, cross-page observedPages, cross-turn uiTree 500ms guard, and in-flight call preservation on timeout", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-audit-"));
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Comprehensive audit gap coverage",
        workspace_root: tmp,
      });
      const { traceFile } = extractPreflightPaths(pre);

      // 1. All 8 action methods render >>> timeline lines + ANR reminder
      harness.pendingAnrs.push({
        timestampMs: Date.now() + 20,
        app: "com.demo",
        pid: 4321,
        reason: "Input dispatching timed out",
        exitInfo: null,
        preAnrLogs: ["main tid=1 blocked"],
      });
      const allActionsRes = await tools.get("tea_run_code")!({
        description: "Exercise all 8 actions and trigger ANR reminder",
        code: `
          await tea.openApp("com.demo");
          await tea.openUrl("https://example.com");
          await tea.click({ matchText: "Welcome" });
          await tea.typeText("hi");
          await tea.setClipboard("clip");
          await tea.swipe({ direction: "up" });
          await tea.pressKey("back");
          await tea.closeApp("com.demo");
        `,
      });
      expect(allActionsRes.isError, textOf(allActionsRes)).toBe(false);
      const actOut = textOf(allActionsRes);
      expect(actOut).toContain(">>> openApp(com.demo)  ok");
      expect(actOut).toContain('>>> openUrl("https://example.com")  ok');
      expect(actOut).toContain(">>> click(");
      expect(actOut).toContain('>>> typeText("hi")');
      expect(actOut).toContain('>>> setClipboard("clip")  ok');
      expect(actOut).toContain(">>> swipe(up");
      expect(actOut).toContain(">>> pressKey(back)  ok");
      expect(actOut).toContain(">>> closeApp(com.demo)  ok");
      expect(actOut).toContain("anr                   ");
      expect(actOut).toContain("<system-reminder>");
      expect(actOut).toContain("ANR detected during run:");

      // 1b. Watchdog event triggers watchdog log + timeline + reminder without altering ANR text
      harness.pendingWatchdogs.push({
        timestampMs: Date.now() + 25,
        app: "com.ios.demo",
        pid: 888,
        terminationCode: "0x8badf00d",
        reason: "scene-update timed out",
        stack: ["0 CoreFoundation 0x1234"],
      });
      const wdRes = await tools.get("tea_run_code")!({
        description: "Trigger watchdog termination reminder",
        code: `await tea.uiTree();`,
      });
      expect(wdRes.isError, textOf(wdRes)).toBe(false);
      const wdOut = textOf(wdRes);
      expect(wdOut).toContain("watchdog              ");
      expect(wdOut).toContain("0x8badf00d");
      expect(wdOut).toContain("watchdog-0001.log");
      expect(wdOut).toContain("<system-reminder>");
      expect(wdOut).toContain("Watchdog termination detected during run:");
      expect(wdOut).not.toContain("ANR detected during run:");

      // 2. All 5 observation method error lines in timeline + excluded map.overview error omits timeline
      harness.failNextTree = true;
      harness.failNextShot = true;
      harness.failNextWaitTransient = true;
      harness.findResults = ["__ERR__:missing target"];
      harness.findIdx = 0;
      const obsErrRes = await tools.get("tea_run_code")!({
        description: "Collect error timeline rows for all 5 observation methods",
        code: `
          const shotOk = await tea.screenshot().catch(() => null);
          await tea.uiTree().catch(() => null);
          await tea.findElements({ matchText: "Missing" }).catch(() => null);
          await tea.waitTransient({ matchText: "Nope" }).catch(() => null);
          const realShot = await tea.screenshot();
          await tea.fastFindByImage(realShot, "Close").catch(() => null);
          inspect("obsErrorsDone", shotOk === null);
        `,
      });
      expect(obsErrRes.isError, textOf(obsErrRes)).toBe(false);
      const obsErrText = textOf(obsErrRes);
      expect(obsErrText).toContain("screenshot            error command_failed");
      expect(obsErrText).toContain("uiTree                error command_failed");
      expect(obsErrText).toContain("findElements          error command_failed");
      expect(obsErrText).toContain("waitTransient         error command_failed");
      expect(obsErrText).toContain("fastFindByImage       error vision_not_configured");

      // 2b. findElements returns { page, matches: "", count: 0 } cleanly on 0 matches,
      // while swipe({ within }) still throws element_not_found on empty find_elements response.
      harness.findResults = ["", "[1080x2400 rotation=0]", ""];
      harness.findIdx = 0;
      const zeroFindRes = await tools.get("tea_run_code")!({
        description: "Verify 0-match findElements returns empty without throwing and swipe within still errors",
        code: `
          const emptyHit = await tea.findElements({ matchText: "Missing" });
          const headerOnlyHit = await tea.findElements({ matchText: "HeaderOnly" });
          let swipeErrCode = null;
          try {
            await tea.swipe({ direction: "up", within: { matchText: "MissingBox" } });
          } catch (err) {
            swipeErrCode = (err && typeof err === "object" && "code" in err) ? err.code : String(err);
          }
          inspect(JSON.stringify({ emptyHit, headerOnlyHit, swipeErrCode }));
        `,
      });
      expect(zeroFindRes.isError, textOf(zeroFindRes)).toBe(false);
      const zeroFindText = textOf(zeroFindRes);
      expect(zeroFindText).toContain("-> 0 matched");
      const zeroMatchJson = zeroFindText.match(/\{"emptyHit":.*\}/);
      expect(zeroMatchJson).not.toBeNull();
      const parsedZero = JSON.parse(zeroMatchJson![0]) as {
        emptyHit: { page: string | null; matches: string; count: number };
        headerOnlyHit: { page: string | null; matches: string; count: number };
        swipeErrCode: string | null;
      };
      expect(parsedZero.emptyHit).toEqual({ page: "com.demo/.EntryActivity", matches: "", count: 0 });
      expect(parsedZero.headerOnlyHit).toEqual({ page: "com.demo/.EntryActivity", matches: "", count: 0 });
      expect(parsedZero.swipeErrCode).toBe("element_not_found");

      const excludedErrRes = await tools.get("tea_run_code")!({
        description: "Failing excluded map.overview omits timeline",
        code: `await tea.map.overview({ badKey: 1 } as never);`,
      });
      expect(excludedErrRes.isError).toBe(true);
      const excludedErrText = textOf(excludedErrRes);
      expect(excludedErrText).toMatch(/^status: error \(\d+\.\ds\)\nerror: /);
      expect(excludedErrText).not.toContain("timeline:");

      // 3. JS error name preservation (ReferenceError, empty TypeError) + transpile error format
      const refErrRes = await tools.get("tea_run_code")!({
        description: "ReferenceError preserves error name",
        code: `inspect((undeclaredVarForTest as unknown));`,
      });
      expect(refErrRes.isError).toBe(true);
      expect(textOf(refErrRes)).toMatch(/^status: error \(\d+\.\ds\)\nerror: ReferenceError:/);

      const emptyTypeErrRes = await tools.get("tea_run_code")!({
        description: "Empty-message TypeError preserves TypeError name",
        code: `throw new TypeError();`,
      });
      expect(emptyTypeErrRes.isError).toBe(true);
      expect(textOf(emptyTypeErrRes)).toMatch(/^status: error \(\d+\.\ds\)\nerror: TypeError$/);

      const transpileErrRes = await tools.get("tea_run_code")!({
        description: "Transpile error follows unified status/error format",
        code: `return 123;`,
      });
      expect(transpileErrRes.isError).toBe(true);
      const transpileText = textOf(transpileErrRes);
      expect(transpileText).toMatch(/^status: error \(\d+\.\ds\)\nerror: /);
      expect(transpileText).not.toContain("timeline:");

      // 4. CUA util.inspect: depth > 4, array > 100, string > 10000, no ANSI, circular, inspect(snap.tree) not intercepted
      const deepInspectRes = await tools.get("tea_run_code")!({
        description: "Verify unlimited util.inspect options, circular guard, and raw tree string",
        code: `
          const snap = await tea.uiTree();
          const deep = { a: { b: { c: { d: { e: { f: "deepest-leaf" } } } } } };
          const bigArr = Array.from({ length: 120 }, (_, i) => i);
          const longStr = "A".repeat(11_000) + "TAIL_MARKER";
          const circ: Record<string, unknown> = { name: "root" };
          circ.self = circ;
          inspect({ deep, bigArr, longStr, circ });
          inspect(snap.tree);
        `,
      });
      expect(deepInspectRes.isError, textOf(deepInspectRes)).toBe(false);
      const deepText = textOf(deepInspectRes);
      expect(deepText).toContain("f: 'deepest-leaf'");
      expect(deepText).not.toContain("[Object]");
      expect(deepText).toContain("119");
      expect(deepText).not.toContain("more items");
      expect(deepText).toContain("TAIL_MARKER");
      expect(deepText).not.toContain("more characters");
      expect(deepText).not.toContain("\u001b[");
      expect(deepText).toContain("[Circular *1]");
      expect(deepText).toContain('TextView text="Welcome"');

      // 5. Cross-turn 1s uiTree guard + return-to-start spacing + cross-page observedPages filtering
      //    Previous turn just called uiTree(); immediately calling uiTree() in a NEW turn must auto-delay!
      harness.currentPage = "com.demo/.DetailActivity";
      harness.pendingEvents.push(
        {
          epochMs: Date.now() + 10,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/.MainActivity", // previously visited page in observedPages
          pid: null,
          detail: 'com.demo.MainActivity ("Demo")',
        },
        {
          epochMs: Date.now() + 20,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/com.demo.dialog.MainActivity", // same simple name, different class!
          pid: null,
          detail: "com.demo.dialog.MainActivity",
        },
      );
      const tCrossTurn = Date.now();
      const crossTurnTreeRes = await tools.get("tea_run_code")!({
        description: "Verify cross-turn 500ms uiTree delay and observedPages filtering",
        code: `
          const s = await tea.uiTree();
          inspect(s.page);
        `,
      });
      expect(crossTurnTreeRes.isError, textOf(crossTurnTreeRes)).toBe(false);
      expect(Date.now() - tCrossTurn).toBeGreaterThanOrEqual(350);
      const crossTurnTreeText = textOf(crossTurnTreeRes);
      expect(crossTurnTreeText).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(crossTurnTreeText).toContain("<system-reminder>");
      expect(crossTurnTreeText).toContain("minimum interval 500ms");
      expect(crossTurnTreeText).not.toContain('com.demo.MainActivity ("Demo")');
      expect(crossTurnTreeText).toContain("com.demo.dialog.MainActivity");

      // 5b. Actions between uiTree calls do NOT reset the 500ms throttle timer, and multiple throttles summarize cleanly
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const multiThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify action does not reset uiTree throttle and multiple hits summarize in reminder",
        code: `
          await tea.click({ matchText: "Welcome" });
          await tea.uiTree();
          await tea.uiTree();
        `,
      });
      expect(multiThrottleRes.isError, textOf(multiThrottleRes)).toBe(false);
      const multiThrottleText = textOf(multiThrottleRes);
      expect(multiThrottleText).toMatch(/uiTree\(\) was throttled 2 times \(minimum interval 500ms, waited \d+\.\ds total\)/);

      // 6. Idle worker unexpected exit between runs triggers REPL-cleared <system-reminder> on next run
      const childProc = (server.repl as unknown as { child: { kill: (sig: string) => void } | null }).child;
      expect(childProc).not.toBeNull();
      childProc!.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 150));
      const afterIdleCrash = await tools.get("tea_run_code")!({
        description: "Verify idle worker crash triggers REPL cleared reminder",
        code: `inspect("recovered-after-idle-exit");`,
      });
      expect(afterIdleCrash.isError, textOf(afterIdleCrash)).toBe(false);
      const idleCrashText = textOf(afterIdleCrash);
      expect(idleCrashText).toContain("recovered-after-idle-exit");
      expect(idleCrashText).toContain("<system-reminder>");
      expect(idleCrashText).toContain("REPL runtime state was cleared");

      // 7. uiTree 500ms guard: return-to-start timing (slow first uiTree) AND cancellation during 500ms auto-wait sleep
      harness.treeDelayMs = 300;
      const tSlowStart = Date.now();
      const slowSpacingRes = await tools.get("tea_run_code")!({
        description: "Verify return-to-start spacing when first uiTree is slow",
        code: `
          await tea.uiTree();
          await tea.uiTree();
        `,
      });
      const slowSpacingElapsed = Date.now() - tSlowStart;
      harness.treeDelayMs = 0;
      expect(slowSpacingRes.isError, textOf(slowSpacingRes)).toBe(false);
      // 300ms (tree1) + 500ms (wait) + 300ms (tree2) >= 1000ms (start-to-start would only be ~800ms)
      expect(slowSpacingElapsed).toBeGreaterThanOrEqual(1000);

      // Immediately cancel next uiTree while it is inside the 500ms auto-wait sleep
      const acSleep = new AbortController();
      const cancelSleepStart = Date.now();
      setTimeout(() => acSleep.abort(), 180);
      const cancelSleepRes = await tools.get("tea_run_code")!(
        {
          description: "Cancel uiTree during 500ms auto-wait sleep",
          code: `await tea.uiTree();`,
        },
        acSleep.signal,
      );
      expect(Date.now() - cancelSleepStart).toBeLessThan(450);
      expect(cancelSleepRes.isError).toBe(true);
      const cancelSleepText = textOf(cancelSleepRes);
      expect(cancelSleepText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(cancelSleepText).toContain("uiTree                error timeout");

      // 8. Hung action on timeout is preserved in timeline: and trace.jsonl (before run_code_end)
      harness.hangNextClick = true;
      const hungClickRes = await tools.get("tea_run_code")!({
        description: "Timeout while click is in flight",
        timeout_ms: 250,
        code: `await tea.click({ matchText: "Welcome" });`,
      });
      expect(hungClickRes.isError).toBe(true);
      const hungClickText = textOf(hungClickRes);
      expect(hungClickText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(hungClickText).toContain("timeline:");
      expect(hungClickText).toContain('>>> click(text="Welcome")  error timeout');
      expect(hungClickText).toContain("<system-reminder>");
      const traceAll = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const lastEndIdx = traceAll.length - 1;
      expect(traceAll[lastEndIdx]?.type).toBe("run_code_end");
      const lastActionIdx = traceAll.findLastIndex(
        (r) => r.type === "action" && r.op === "click" && r.ok === false && r.error_code === "timeout",
      );
      expect(lastActionIdx).toBeGreaterThanOrEqual(0);
      expect(lastActionIdx).toBeLessThan(lastEndIdx);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces Task 3 runtime contract: appId/matchLabel/matchType, dynamic capabilities, platform gates, action warnings, and unified notification", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-task3-"));
    const androidHarness = createMockHarness();
    let swipeWarningPayload: string | null = null;
    const origPerform = androidHarness.provider.perform.bind(androidHarness.provider);
    androidHarness.provider.perform = async (c, op, body) => {
      if (op === "swipe" && swipeWarningPayload !== null) {
        const res = swipeWarningPayload;
        swipeWarningPayload = null;
        return res;
      }
      return origPerform(c, op, body);
    };

    const iosHarness = createMockHarness();
    (iosHarness.provider as { platform: TargetPlatform }).platform = "ios-simulator";
    iosHarness.currentPage = "com.apple.Preferences";
    iosHarness.provider.capabilities = () => ({
      platform: "ios-simulator",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
    });
    iosHarness.provider.apps = async () => [
      { appId: "com.apple.Preferences", name: "Settings" },
    ];
    iosHarness.provider.launch = async (_c, appId) => {
      iosHarness.launches.push({ pkg: appId });
      iosHarness.currentPage = appId;
      return appId;
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "ios-simulator" ? iosHarness.provider : androidHarness.provider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Offline capabilities return platform: null and empty/false platform capability flags
      const offlineRes = await tools.get("tea_run_code")!({
        description: "Check offline getCapabilities defaults",
        code: `inspect(await tea.getCapabilities());`,
      });
      expect(offlineRes.isError).toBe(false);
      const offlineText = textOf(offlineRes);
      expect(offlineText).toContain("platform: null");
      expect(offlineText).toContain("activeSession: false");
      expect(offlineText).toContain("supportedKeys: []");
      expect(offlineText).toContain("supportsAppEntry: false");
      expect(offlineText).toContain("supportsInputAppend: false");

      // 2. Android session capabilities, appId/matchLabel/matchType, notification waitTransient, and action warnings
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android Task 3 contract",
        workspace_root: tmp,
      });

      androidHarness.waitTransientResults = [
        { matched: true, timedOut: false, kind: "notification", text: "验证码 4321", elapsedMs: 32 },
      ];
      androidHarness.waitTransientIdx = 0;
      swipeWarningPayload = JSON.stringify({
        ok: true,
        detail: "swiped",
        warning: "Swipe clamped to safe area",
      });

      const androidRes = await tools.get("tea_run_code")!({
        description: "Verify Android capabilities, renamed selectors, listApps, waitTransient notification, and warning",
        code: `
          const caps = await tea.getCapabilities();
          const apps = await tea.listApps();
          const openRes = await tea.openApp({ appId: "com.demo", entry: ".MainActivity" });
          const clickRes = await tea.click({ matchLabel: "Close", matchType: "Button" });
          const findRes = await tea.findElements({ matchLabel: "Close", matchType: "Button" });
          const swipeRes = await tea.swipe({ direction: "up" });
          const closeRes = await tea.closeApp({ appId: "com.demo" });
          const notif = await tea.waitTransient({ matchText: "验证码" });
          inspect({ caps, apps: apps.apps, openRes, clickRes, findCount: findRes.count, swipeRes, closeRes, notif });
        `,
      });
      expect(androidRes.isError, textOf(androidRes)).toBe(false);
      const androidText = textOf(androidRes);
      expect(androidText).toContain("platform: 'android'");
      expect(androidText).toContain("supportsAppEntry: true");
      expect(androidText).toContain("supportsInputAppend: true");
      expect(androidText).toContain("'notifications'");
      expect(androidText).toContain("appId: 'com.demo'");
      expect(androidText).toContain("appId: 'com.other'");
      expect(androidText).toContain("warning: 'Swipe clamped to safe area'");
      expect(androidText).toContain("detail: 'swiped'");
      expect(androidText).toContain("kind: 'notification'");
      expect(androidText).toContain("Swipe clamped to safe area");
      expect(androidText).toContain("matched notification");
      expect(androidText).not.toContain("announcement");

      const clickCall = androidHarness.performs.find((p) => p.op === "click_element");
      expect(clickCall?.body.selector).toMatchObject({
        label: "Close",
        element_type: "Button",
      });
      const findCall = androidHarness.performs.find((p) => p.op === "find_elements");
      expect(findCall?.body.selector).toMatchObject({
        label: "Close",
        element_type: "Button",
      });

      // 3. Mock iOS Simulator session: capabilities + platform gates on openApp(entry), typeText(append / empty), pressKey(unsupported_key)
      await server.sessions.start({
        platform: "ios-simulator",
        goal: "Verify iOS Task 3 capabilities and platform gates",
        workspace_root: tmp,
      });

      const iosRes = await tools.get("tea_run_code")!({
        description: "Verify iOS capabilities and platform gate rejections",
        code: `
          const caps = await tea.getCapabilities();
          const gateErrors: Record<string, string> = {};
          const gateMsgs: Record<string, string> = {};
          const capture = async (name: string, fn: () => Promise<unknown>) => {
            try {
              await fn();
              gateErrors[name] = "DID_NOT_THROW";
            } catch (err) {
              const e = err as Error & { code?: string };
              gateErrors[name] = e.code ?? "NO_CODE";
              gateMsgs[name] = e.message;
            }
          };
          await capture("openApp_entry_str", () => tea.openApp("com.apple.Preferences", { entry: "Main" }));
          await capture("openApp_entry_obj", () => tea.openApp({ appId: "com.apple.Preferences", entry: "Main" }));
          await capture("typeText_append_true", () => tea.typeText({ text: "hi", append: true } as any));
          await capture("typeText_append_false", () => tea.typeText({ text: "hi", append: false } as any));
          await capture("typeText_shorthand_append", () => (tea.typeText as any)("hi", { append: true }));
          await capture("typeText_empty_str", () => tea.typeText(""));
          await capture("typeText_empty_obj", () => tea.typeText({ text: "" }));
          await capture("typeText_selector_key", () => tea.typeText({ text: "hi", matchId: "f" } as any));
          await capture("pressKey_back", () => tea.pressKey("back"));
          await capture("pressKey_recents", () => tea.pressKey("recents"));
          await capture("pressKey_notifications", () => tea.pressKey("notifications"));
          const okOpen = await tea.openApp("com.apple.Preferences");
          const okTypeStr = await tea.typeText("hi");
          const okTypeObj = await tea.typeText({ text: "there" });
          const okKey = await tea.pressKey("home");
          inspect({
            caps,
            gateErrors,
            emptyHintOk:
              (gateMsgs.typeText_empty_str ?? "").includes("does not clear") &&
              (gateMsgs.typeText_empty_str ?? "").includes("backspace"),
            hasLegacyInputText: "inputText" in tea,
            okOpen,
            okTypeStr,
            okTypeObj,
            okKey,
          });
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      const iosText = textOf(iosRes);
      expect(iosText).toContain("platform: 'ios-simulator'");
      expect(iosText).toContain("supportedKeys: [ 'home', 'enter', 'backspace' ]");
      expect(iosText).toContain("supportsAppEntry: false");
      expect(iosText).toContain("supportsInputAppend: false");
      expect(iosText).toContain("openApp_entry_str: 'invalid_argument'");
      expect(iosText).toContain("openApp_entry_obj: 'invalid_argument'");
      expect(iosText).toContain("typeText_append_true: 'invalid_argument'");
      expect(iosText).toContain("typeText_append_false: 'invalid_argument'");
      expect(iosText).toContain("typeText_shorthand_append: 'invalid_argument'");
      expect(iosText).toContain("typeText_empty_str: 'invalid_argument'");
      expect(iosText).toContain("typeText_empty_obj: 'invalid_argument'");
      expect(iosText).toContain("typeText_selector_key: 'invalid_argument'");
      expect(iosText).toContain("emptyHintOk: true");
      expect(iosText).toContain("hasLegacyInputText: false");
      expect(iosText).toContain("pressKey_back: 'unsupported_key'");
      expect(iosText).toContain("pressKey_recents: 'unsupported_key'");
      expect(iosText).toContain("pressKey_notifications: 'unsupported_key'");
      expect(iosText).toContain("dispatched: true");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("ensures sandbox realm errors/arrays, null-prototype & Symbol throws, and swipe prep errorDetail wrapping without double-wrapping (P0-5 & P1-A1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-p0p1-"));
    const prevJev = {
      JEV_PROVIDER: process.env.JEV_PROVIDER,
      JEV_API_KEY: process.env.JEV_API_KEY,
      JEV_BASE_URL: process.env.JEV_BASE_URL,
      JEV_MODEL: process.env.JEV_MODEL,
    };
    delete process.env.JEV_PROVIDER;
    delete process.env.JEV_API_KEY;
    delete process.env.JEV_BASE_URL;
    delete process.env.JEV_MODEL;

    const harness = createMockHarness();
    let failNextSwipePerform = false;
    const origPerform = harness.provider.perform.bind(harness.provider);
    harness.provider.perform = async (c, op, body) => {
      if (op === "swipe" && failNextSwipePerform) {
        failNextSwipePerform = false;
        throw DeviceError.command("gesture rejected by device");
      }
      return origPerform(c, op, body);
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify P0-5 realm checks and P1-A1 swipe error formatting",
        workspace_root: tmp,
      });

      // 1. P0-5: caught tea.* error is instanceof Error, parseTree().roots is instanceof Array,
      //    and throw Object.create(null) / Symbol does not crash worker!
      const realmRes = await tools.get("tea_run_code")!({
        description: "Verify sandbox Error/Array realm identity",
        code: `
          const sentinel = "worker-survived";
          const snap = await tea.uiTree();
          const parsed = parseTree(snap);
          let rpcIsError = false;
          let rpcCode = "";
          try {
            await tea.pressKey("not_a_real_key" as never);
          } catch (e) {
            rpcIsError = e instanceof Error;
            rpcCode = (e as Error & { code?: string }).code ?? "";
          }
          inspect(JSON.stringify({
            rootsIsArray: parsed.roots instanceof Array,
            rpcIsError,
            rpcCode,
          }));
        `,
      });
      expect(realmRes.isError, textOf(realmRes)).toBe(false);
      const realmText = textOf(realmRes);
      expect(realmText).toContain('"rootsIsArray":true');
      expect(realmText).toContain('"rpcIsError":true');
      expect(realmText).toContain('"rpcCode":"invalid_argument"');

      const nullProtoThrow = await tools.get("tea_run_code")!({
        description: "Throw Object.create(null) without crashing worker",
        code: `throw Object.create(null);`,
      });
      expect(nullProtoThrow.isError).toBe(true);
      expect(textOf(nullProtoThrow)).not.toContain("REPL worker exited");

      const symThrow = await tools.get("tea_run_code")!({
        description: "Throw Symbol without crashing worker",
        code: `throw Symbol("boom");`,
      });
      expect(symThrow.isError).toBe(true);
      expect(textOf(symThrow)).toContain("Symbol(boom)");
      expect(textOf(symThrow)).not.toContain("REPL worker exited");

      const surviveRes = await tools.get("tea_run_code")!({
        description: "Verify worker and bindings survived non-Error throws",
        code: `inspect(sentinel);`,
      });
      expect(surviveRes.isError).toBe(false);
      expect(textOf(surviveRes)).toContain("inspect               worker-survived");
      expect(textOf(surviveRes)).not.toContain("REPL runtime state was cleared");

      // 2. P1-A1: swipe prep DeviceErrors are wrapped with errorDetail ([code] op=swipe ... | next: ...),
      //    respecting visionConfigured=false, and runAction errors are NOT double-wrapped!
      harness.findResults = [""];
      harness.findIdx = 0;
      const swipeWithinMissing = await tools.get("tea_run_code")!({
        description: "Verify swipe within missing formats errorDetail without fastFindByImage",
        code: `await tea.swipe({ direction: "up", within: { matchText: "MissingBox" } });`,
      });
      expect(swipeWithinMissing.isError).toBe(true);
      const withinErrText = textOf(swipeWithinMissing);
      expect(withinErrText).toContain("[element_not_found] op=swipe");
      expect(withinErrText).toContain("next:");
      expect(withinErrText).not.toContain("fastFindByImage");

      // Fresh session with unparseable tree dimensions -> swipe prep throws display_metrics_unavailable
      harness.trees = ["no-dimensions-header"];
      harness.treeIdx = 0;
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify swipe display_metrics_unavailable prep error",
        workspace_root: tmp,
      });
      const swipeNoMetrics = await tools.get("tea_run_code")!({
        description: "Verify swipe prep display_metrics_unavailable wraps errorDetail",
        code: `await tea.swipe({ direction: "up" });`,
      });
      expect(swipeNoMetrics.isError).toBe(true);
      const noMetricsText = textOf(swipeNoMetrics);
      expect(noMetricsText).toContain("[display_metrics_unavailable] op=swipe");
      expect(noMetricsText).toContain("next:");

      // Mode 2 percent drag also wraps display_metrics_unavailable via errorDetail
      const dragNoMetrics = await tools.get("tea_run_code")!({
        description: "Verify drag percent prep display_metrics_unavailable wraps errorDetail",
        code: `await tea.swipe({ from: [50, 80], to: [50, 20], unit: "percent" });`,
      });
      expect(dragNoMetrics.isError).toBe(true);
      expect(textOf(dragNoMetrics)).toContain("[display_metrics_unavailable] op=swipe");
      expect(textOf(dragNoMetrics)).toContain("next:");

      // runAction error during swipe must NOT be double-wrapped
      failNextSwipePerform = true;
      const swipeExecFail = await tools.get("tea_run_code")!({
        description: "Verify swipe runAction error is formatted once without double wrapping",
        code: `await tea.swipe({ from: [100, 500], to: [100, 200] });`,
      });
      expect(swipeExecFail.isError).toBe(true);
      const execFailText = textOf(swipeExecFail);
      expect(execFailText).toContain("[command_failed] op=swipe");
      expect(execFailText.match(/op=swipe/g)).toHaveLength(1);
    } finally {
      await server.dispose();
      for (const [k, v] of Object.entries(prevJev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("collects passive manual user_interaction events into timeline, trace.jsonl, and a single <system-reminder> on both device and pure-JS turns", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-user-interaction-"));
    const harness = createMockHarness();
    // Simulate a 60s device clock skew to verify hostEpochMs -> deviceEpochMs alignment
    harness.deviceNowOffsetMs = 60_000;
    const server = new TeaServer({ sessions: new SessionManager(() => harness.provider) });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify manual user interaction reminder pipeline",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const runDir = server.sessions.getActive()!.runDir;

      // 1. Multiple manual interactions buffered before a device-touching turn ->
      //    timeline shows user_interaction aligned near 0.0s, trace.jsonl logs events, and 1 concise <system-reminder> fires.
      const tBefore = Date.now() - 2000;
      harness.pendingBufferedEvents.push(
        { hostEpochMs: tBefore, detail: "touch" },
        { hostEpochMs: tBefore + 1200, detail: "key (back)" },
      );
      const turn1 = await tools.get("tea_run_code")!({
        description: "Observe after manual user interactions",
        code: `const snap = await tea.uiTree(); inspect(snap.page);`,
      });
      expect(turn1.isError).toBe(false);
      const text1 = textOf(turn1);
      expect(text1).toContain("user_interaction      touch");
      expect(text1).toContain("user_interaction      key (back)");
      // Clock alignment check: must be around -2.0s / -0.8s, NOT -62.0s
      expect(text1).not.toMatch(/-\d{2}\.\ds\s+user_interaction/);
      expect(text1).toContain("<system-reminder>");
      const reminderMatches1 = text1.match(/Manual user interaction was detected on the device/g) ?? [];
      expect(reminderMatches1).toHaveLength(1);

      // 2. Next turn with NO new manual interaction does NOT repeat the reminder
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now() - 1000;
      const turn2 = await tools.get("tea_run_code")!({
        description: "Untouched turn stays quiet",
        code: `const snap2 = await tea.uiTree(); inspect(snap2.page);`,
      });
      expect(turn2.isError).toBe(false);
      const text2 = textOf(turn2);
      expect(text2).not.toContain("user_interaction");
      expect(text2).not.toContain("<system-reminder>");

      // 3. Pure JS turn (no tea.* device call) still drains passive user interactions with zero pollSystemEvents I/O
      const pollCallsBefore = harness.pollSystemCalls.length;
      harness.pendingBufferedEvents.push({ hostEpochMs: Date.now() - 500, detail: "touch" });
      const turn3 = await tools.get("tea_run_code")!({
        description: "Pure JS inspection after manual touch",
        code: `inspect("reusing-cached-snap");`,
      });
      expect(turn3.isError).toBe(false);
      expect(harness.pollSystemCalls.length).toBe(pollCallsBefore);
      const text3 = textOf(turn3);
      expect(text3).toContain("user_interaction      touch");
      expect(text3).toContain("inspect               reusing-cached-snap");
      expect(text3).toContain("<system-reminder>");
      expect(text3).toContain("Manual user interaction was detected on the device");

      // 4. Trace records all 3 user_interaction events
      const traceLines = fs
        .readFileSync(runDir.tracePath(), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const uiTraceEvents = traceLines.filter(
        (entry) => entry.type === "event" && entry.kind === "user_interaction",
      );
      expect(uiTraceEvents).toHaveLength(3);
      expect(uiTraceEvents.map((e) => e.detail)).toEqual(["touch", "key (back)", "touch"]);

      // 5. Platform-scoped API reference: Android documents user_interaction, iOS does not
      const androidRef = textOf(await tools.get("tea_get_api_reference")!({}));
      expect(androidRef).toContain("user_interaction");
      await tools.get("landing")!({ note: "done" });
      const iosRef = textOf(await tools.get("tea_get_api_reference")!({ platform: "ios-simulator" }));
      expect(iosRef).not.toContain("user_interaction");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["ios-simulator", "ios-device"] as const)(
    "returns app on %s uiTree/findElements/screenshot/getCapabilities, keeps implicit parseTree(snap.tree) in iOS mode, and emits app_changed",
    async (iosVariant) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-app-semantics-"));
    let activeBundle = "com.apple.Preferences";
    let pendingSignalEvents: Array<{ epochMs: number; kind: "notification"; pkg: string | null; component: null; pid: null; detail: string }> = [];
    let signalClockBiasMs = 0;
    const iosMock: DeviceProvider = {
      platform: iosVariant,
      capabilities: () => ({
        platform: iosVariant,
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
      }),
      async prepare(requested?: string | null): Promise<PrepareResult> {
        return {
          connection: { serial: requested ?? "IOS-SIM-1", token: "tok-ios" },
          warnings: [],
        };
      },
      async deviceEpochMs(): Promise<number> {
        return Date.now();
      },
      async page(): Promise<string | null> {
        return activeBundle;
      },
      async tree(): Promise<string> {
        return `[1179x2556 rotation=0]\n- Application app-id="${activeBundle}" [0,0][1179,2556]\n  - Button text="General" [60,300][1119,420]`;
      },
      async shot() {
        const bytes = await makePngBytes(120);
        return { bytes, meta: { width: 1179, height: 2556, format: "png" } };
      },
      async apps(): Promise<AppInfo[]> {
        return [{ appId: "com.apple.Preferences", name: "Settings" }];
      },
      async launch(_c: Connection, appId: string): Promise<string> {
        activeBundle = appId;
        return appId;
      },
      async stop(): Promise<void> {},
      async openUrl(_c: Connection, url: string): Promise<string> {
        return url;
      },
      async setClipboard(_c: Connection, text: string): Promise<string> {
        return `clipboard set (${text.length} chars)`;
      },
      async pressKey(_c: Connection, key: string): Promise<string> {
        return `key ${key}`;
      },
      async perform(_c: Connection, op: DeviceOp): Promise<string> {
        if (op === "find_elements") {
          return `[1179x2556 rotation=0]\n- Button text="General" [60,300][1119,420]`;
        }
        return JSON.stringify({ ok: true, detail: "ok" });
      },
      async waitTransient(): Promise<TransientWaitResult> {
        return { matched: false, timedOut: true, elapsedMs: 100 };
      },
      async uiSignals(): Promise<UiSignals> {
        const events = pendingSignalEvents.splice(0);
        return {
          nowEpochMs: Date.now() + signalClockBiasMs,
          keyboardVisible: false,
          activeApp: activeBundle,
          events,
        };
      },
      async pollCrashes() {
        return { reports: [], maxEpochMs: null };
      },
      async pollSystemEvents(_c, _since, _tracked, _baseline, envBaseline) {
        return {
          events: [],
          anrs: [],
          watchdogs: [],
          maxEpochMs: null,
          updatedEnv: envBaseline,
          discoveredPackages: [],
        };
      },
    };

    const server = new TeaServer({ sessions: new SessionManager(() => iosMock) });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: iosVariant,
        goal: "Verify iOS app and app_changed semantics",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const preText = textOf(pre);
      expect(preText).toContain(`platform: ${iosVariant}`);
      expect(preText).toContain("app: com.apple.Preferences");
      expect(preText).not.toContain("\npage:");
      const { traceFile } = extractPreflightPaths(pre);

      const run1 = await tools.get("tea_run_code")!({
        description: "Verify iOS return shapes, implicit parseTree(snap.tree) omits Android flags, and app_changed emits on app switch",
        code: `
          const caps = await tea.getCapabilities();
          const snap = await tea.uiTree();
          const parsedFromRaw = parseTree(snap.tree);
          const btnFromRaw = parsedFromRaw.find((n) => n.text === "General");
          const parsed = parseTree(snap);
          const btn = parsed.find((n) => n.text === "General");
          const found = await tea.findElements({ matchText: "General" });
          const shot = await tea.screenshot();
          await tea.openApp("com.apple.mobilesafari");
          const afterSnap = await tea.uiTree();
          inspect({
            capsHasApp: "currentApp" in caps,
            capsHasPage: "currentPage" in caps,
            currentApp: caps.currentApp,
            snapApp: snap.app,
            snapHasPage: "page" in snap,
            foundApp: found.app,
            foundHasPage: "page" in found,
            shotApp: shot.app,
            shotHasPage: "page" in shot,
            afterApp: afterSnap.app,
            btnHasClickable: btn ? ("clickable" in btn) : null,
            rawBtnHasClickable: btnFromRaw ? ("clickable" in btnFromRaw) : null,
          });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);
      expect(out1).toContain("capsHasApp: true");
      expect(out1).toContain("capsHasPage: false");
      expect(out1).toContain("currentApp: 'com.apple.Preferences'");
      expect(out1).toContain("snapApp: 'com.apple.Preferences'");
      expect(out1).toContain("snapHasPage: false");
      expect(out1).toContain("foundApp: 'com.apple.Preferences'");
      expect(out1).toContain("foundHasPage: false");
      expect(out1).toContain("shotApp: 'com.apple.Preferences'");
      expect(out1).toContain("shotHasPage: false");
      expect(out1).toContain("afterApp: 'com.apple.mobilesafari'");
      expect(out1).toContain("btnHasClickable: false");
      expect(out1).toContain("rawBtnHasClickable: false");
      expect(out1).toContain("app_changed           com.apple.Preferences -> com.apple.mobilesafari");
      expect(out1).not.toContain("page_changed");

      // Mid-run app_changed observed via uiTree() must be stamped BEFORE a later notification (not at end-of-run nowEpochMs)
      const run2BaseMs = Date.now();
      signalClockBiasMs = 2000;
      pendingSignalEvents.push({
        epochMs: run2BaseMs + 1200,
        kind: "notification",
        pkg: "com.apple.mobilesafari",
        component: null,
        pid: null,
        detail: '[com.apple.mobilesafari] "Loaded"',
      });
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify mid-run observed app_changed timestamp precedes later notification",
        code: `
          await tea.openApp("com.example.Notes");
          await tea.uiTree();
        `,
      });
      expect(run2.isError, textOf(run2)).toBe(false);
      const out2 = textOf(run2);
      const appChangedIdx = out2.indexOf("app_changed           com.apple.mobilesafari -> com.example.Notes");
      const notifIdx = out2.indexOf('notification          [com.apple.mobilesafari] "Loaded"');
      expect(appChangedIdx).toBeGreaterThan(-1);
      expect(notifIdx).toBeGreaterThan(appChangedIdx);

      // trace.jsonl method entries on iOS must emit `app` consistently (never `page`)
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const methodRows = traceRows.filter(
        (r) => r.type === "action" || r.type === "observe" || r.type === "inspect",
      );
      expect(methodRows.length).toBeGreaterThan(0);
      for (const row of methodRows) {
        expect("app" in row, `iOS trace row for ${String(row.op)} must include app`).toBe(true);
        expect("page" in row, `iOS trace row for ${String(row.op)} must omit page`).toBe(false);
      }

      // Landing closing reminder must guide result.md to record OS family `platform=ios`
      const landRes = await tools.get("landing")!({ reason: "completed", note: "done" });
      expect(landRes.isError).not.toBe(true);
      expect(textOf(landRes)).toContain("platform=ios");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses atomic tree().page without calling provider.page(), records app_changed, and honors explicit null page", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-atomic-tree-"));
    let staleStateApp: string | null = "com.apple.mobilesafari";
    let atomicTreeApp: string | null | undefined = "com.apple.springboard";
    let pageCalls = 0;
    let treeCalls = 0;

    const iosMock: DeviceProvider = {
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
      }),
      async prepare(requested?: string | null): Promise<PrepareResult> {
        return {
          connection: { serial: requested ?? "IOS-SIM-ATOMIC", token: "tok-atomic" },
          warnings: [],
        };
      },
      async deviceEpochMs(): Promise<number> {
        return Date.now();
      },
      async page(): Promise<string | null> {
        pageCalls += 1;
        return staleStateApp;
      },
      async tree() {
        treeCalls += 1;
        const appAttr = atomicTreeApp ? ` app-id="${atomicTreeApp}"` : "";
        return {
          tree: `[1179x2556 rotation=0]\n- Application${appAttr} [0,0][1179,2556]\n  - Button text="Home" [60,300][400,420]`,
          ...(atomicTreeApp !== undefined ? { page: atomicTreeApp } : {}),
        };
      },
      async shot() {
        const bytes = await makePngBytes(120);
        return { bytes, meta: { width: 1179, height: 2556, format: "png" } };
      },
      async apps(): Promise<AppInfo[]> {
        return [{ appId: "com.apple.mobilesafari", name: "Safari" }];
      },
      async launch(_c: Connection, appId: string): Promise<string> {
        return appId;
      },
      async stop(): Promise<void> {},
      async openUrl(_c: Connection, url: string): Promise<string> {
        return url;
      },
      async setClipboard(_c: Connection, text: string): Promise<string> {
        return `clipboard set (${text.length} chars)`;
      },
      async pressKey(_c: Connection, key: string): Promise<string> {
        return `key ${key}`;
      },
      async perform(): Promise<string> {
        return JSON.stringify({ ok: true, detail: "ok" });
      },
      async waitTransient(): Promise<TransientWaitResult> {
        return { matched: false, timedOut: true, elapsedMs: 100 };
      },
      async uiSignals(): Promise<UiSignals> {
        return {
          nowEpochMs: Date.now(),
          keyboardVisible: false,
          activeApp: atomicTreeApp ?? staleStateApp,
          events: [],
        };
      },
      async pollCrashes() {
        return { reports: [], maxEpochMs: null };
      },
      async pollSystemEvents(_c, _since, _tracked, _baseline, envBaseline) {
        return {
          events: [],
          anrs: [],
          watchdogs: [],
          maxEpochMs: null,
          updatedEnv: envBaseline,
          discoveredPackages: [],
        };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosMock),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify atomic tree().page skips redundant page()",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const pageCallsAfterPreflight = pageCalls;
      expect(pageCallsAfterPreflight).toBe(1);

      // 1. tree() supplies page="com.apple.springboard" while stale page() would return "com.apple.mobilesafari"
      const run1 = await tools.get("tea_run_code")!({
        description: "Verify atomic tree().page avoids redundant page() and emits app_changed",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);
      expect(out1).toContain("app: 'com.apple.springboard'");
      expect(out1).toContain("app_changed           com.apple.mobilesafari -> com.apple.springboard");
      expect(treeCalls).toBe(1);
      expect(pageCalls).toBe(pageCallsAfterPreflight);

      // 2. Explicit page: null from tree() is authoritative and still skips provider.page()
      atomicTreeApp = null;
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify explicit null page from tree() does not fall back to provider.page()",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run2.isError, textOf(run2)).toBe(false);
      expect(textOf(run2)).toContain("app: null");
      expect(treeCalls).toBe(2);
      expect(pageCalls).toBe(pageCallsAfterPreflight);

      // 3. When tree() omits page (undefined), uiTree() falls back to provider.page()
      atomicTreeApp = undefined;
      staleStateApp = "com.example.FallbackApp";
      const run3 = await tools.get("tea_run_code")!({
        description: "Verify missing page in tree() falls back to provider.page()",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run3.isError, textOf(run3)).toBe(false);
      expect(textOf(run3)).toContain("app: 'com.example.FallbackApp'");
      expect(treeCalls).toBe(3);
      expect(pageCalls).toBe(pageCallsAfterPreflight + 1);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["ios-simulator", "ios-device"] as const)(
    "enforces iOS-only zero-arg isAccessibilityReady(), pendingLaunchAppId lifecycle, app_not_ready propagation, and zero uiTree throttle interference (%s)",
    async (iosVariant) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-readiness-"));
      let activeBundle = "com.apple.springboard";
      let appReady = false;
      let failNextLaunch = false;
      const readinessCalls: Array<string | null | undefined> = [];
      const treeTargets: Array<string | null | undefined> = [];
      const performCalls: Array<{ op: DeviceOp; body: Record<string, unknown> }> = [];

      const makeMockProvider = (platform: TargetPlatform): DeviceProvider => {
        if (platform === "android") {
          return {
            platform: "android",
            capabilities: () => ({
              platform: "android",
              supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
              supportsAppEntry: true,
              supportsInputAppend: true,
            }),
            async prepare(): Promise<PrepareResult> {
              return { connection: { serial: "AND-1", token: "tok-and" }, warnings: [] };
            },
            async deviceEpochMs() {
              return Date.now();
            },
            async page() {
              return "com.demo/.MainActivity";
            },
            async tree() {
              return '[1080x2400 rotation=0]\n- TextView text="Home" [0,0][100,100]';
            },
            async shot() {
              return { bytes: await makePngBytes(60), meta: { width: 1080, height: 2400, format: "png" } };
            },
            async apps() {
              return [];
            },
            async launch(_c, appId) {
              return appId;
            },
            async stop() {},
            async openUrl(_c, url) {
              return url;
            },
            async setClipboard(_c, text) {
              return `clipboard set (${text.length} chars)`;
            },
            async pressKey(_c, key) {
              return `key ${key}`;
            },
            async perform(_c, op, body) {
              performCalls.push({ op, body });
              return JSON.stringify({ ok: true, detail: "ok" });
            },
            async waitTransient() {
              return { matched: false, timedOut: true, elapsedMs: 10 };
            },
            async uiSignals() {
              return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
            },
            async pollCrashes() {
              return { reports: [], maxEpochMs: null };
            },
            async pollSystemEvents(_c, _s, _t, _l, envBaseline) {
              return {
                events: [],
                anrs: [],
                watchdogs: [],
                maxEpochMs: null,
                updatedEnv: envBaseline,
                discoveredPackages: [],
              };
            },
          };
        }

        return {
          platform,
          capabilities: () => ({
            platform,
            supportedKeys: ["home", "enter", "backspace"],
            supportsAppEntry: false,
            supportsInputAppend: false,
          }),
          async prepare(): Promise<PrepareResult> {
            return { connection: { serial: "IOS-READY-1", token: "tok-ios" }, warnings: [] };
          },
          async deviceEpochMs() {
            return Date.now();
          },
          async page() {
            return activeBundle;
          },
          async isAccessibilityReady(_c, targetAppId) {
            readinessCalls.push(targetAppId);
            if (!appReady && targetAppId) {
              return {
                ready: false,
                app: null,
                detail: `Waiting for ${targetAppId} accessibility server.`,
              };
            }
            const resolvedApp = targetAppId ?? activeBundle;
            activeBundle = resolvedApp;
            return { ready: true, app: resolvedApp };
          },
          async tree(_c, _system, targetAppId) {
            treeTargets.push(targetAppId);
            if (!appReady && targetAppId) {
              throw DeviceError.failure(
                "app_not_ready",
                `Target app ${targetAppId} is still starting.`,
              );
            }
            const resolvedApp = targetAppId ?? activeBundle;
            activeBundle = resolvedApp;
            return {
              tree: `[1179x2556 rotation=0]\n- Application app-id="${resolvedApp}" [0,0][1179,2556]\n  - Button id="list" text="Ready" [40,200][1100,1200]`,
              page: resolvedApp,
            };
          },
          async shot() {
            return { bytes: await makePngBytes(60), meta: { width: 1179, height: 2556, format: "png" } };
          },
          async apps() {
            return [];
          },
          async launch(_c, appId) {
            if (failNextLaunch) {
              failNextLaunch = false;
              throw DeviceError.command(`cannot open ${appId}`);
            }
            return appId;
          },
          async stop() {},
          async openUrl(_c, url) {
            return url;
          },
          async setClipboard(_c, text) {
            return `clipboard set (${text.length} chars)`;
          },
          async pressKey(_c, key) {
            return `key ${key}`;
          },
          async perform(_c, op, body) {
            performCalls.push({ op, body });
            const targetApp = typeof body.target_app === "string" ? body.target_app : null;
            if (!appReady && targetApp) {
              throw DeviceError.failure(
                "app_not_ready",
                `Target app ${targetApp} is still starting.`,
              );
            }
            if (op === "find_elements") {
              return `[1179x2556 rotation=0]\n- Button id="list" text="Ready" [40,200][1100,1200]`;
            }
            return JSON.stringify({ ok: true, detail: "ok" });
          },
          async waitTransient() {
            return { matched: false, timedOut: true, elapsedMs: 10 };
          },
          async uiSignals() {
            return {
              nowEpochMs: Date.now(),
              keyboardVisible: false,
              activeApp: activeBundle,
              events: [],
            };
          },
          async pollCrashes() {
            return { reports: [], maxEpochMs: null };
          },
          async pollSystemEvents(_c, _s, _t, _l, envBaseline) {
            return {
              events: [],
              anrs: [],
              watchdogs: [],
              maxEpochMs: null,
              updatedEnv: envBaseline,
              discoveredPackages: [],
            };
          },
        };
      };

      const server = new TeaServer({
        sessions: new SessionManager((platform) => makeMockProvider(platform)),
      });
      const tools = createDirectToolHandlers(server);

      try {
        // 1. Offline: getCapabilities omits isAccessibilityReady; calling it throws session_missing
        const offlineRes = await tools.get("tea_run_code")!({
          description: "Check offline capabilities and session_missing on isAccessibilityReady",
          code: `
            const caps = await tea.getCapabilities();
            let errCode = "";
            try { await tea.isAccessibilityReady(); } catch (e) { errCode = (e as { code?: string }).code ?? ""; }
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), errCode });
          `,
        });
        expect(offlineRes.isError, textOf(offlineRes)).toBe(false);
        expect(textOf(offlineRes)).toContain("hasMethod: false");
        expect(textOf(offlineRes)).toContain("errCode: 'session_missing'");

        // 2. Android: getCapabilities omits isAccessibilityReady; calling it throws invalid_argument; openApp does not set pendingLaunchAppId
        await tools.get("preflight")!({
          platform: "android",
          goal: "Verify Android omits isAccessibilityReady",
          workspace_root: tmp,
        });
        const androidRes = await tools.get("tea_run_code")!({
          description: "Verify Android rejection and no pendingLaunchAppId",
          code: `
            const caps = await tea.getCapabilities();
            let errMsg = "";
            let errCode = "";
            try {
              await tea.isAccessibilityReady();
            } catch (e) {
              errCode = (e as { code?: string }).code ?? "";
              errMsg = (e as Error).message;
            }
            await tea.openApp("com.demo");
            await tea.findElements({ matchText: "Home" });
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), errCode, errMsg });
          `,
        });
        expect(androidRes.isError, textOf(androidRes)).toBe(false);
        expect(textOf(androidRes)).toContain("hasMethod: false");
        expect(textOf(androidRes)).toContain("errCode: 'invalid_argument'");
        expect(textOf(androidRes)).toContain("is only supported on iOS platforms");
        expect(server.sessions.getActive()?.pendingLaunchAppId).toBeNull();
        expect(performCalls.find((p) => p.op === "find_elements")?.body.target_app).toBeUndefined();
        performCalls.length = 0;

        // 3. iOS: capabilities include isAccessibilityReady, strict zero-arg checks, cold-launch app_not_ready, zero throttle interference
        const iosPre = await tools.get("preflight")!({
          platform: iosVariant,
          goal: "Verify iOS readiness and pendingLaunchAppId lifecycle",
          workspace_root: tmp,
        });
        expect(iosPre.isError).toBeFalsy();
        const { traceFile } = extractPreflightPaths(iosPre);

        // Failed openApp must NOT pollute pendingLaunchAppId
        failNextLaunch = true;
        const failedLaunchRun = await tools.get("tea_run_code")!({
          description: "Verify failed openApp leaves pendingLaunchAppId null",
          code: `
            const caps = await tea.getCapabilities();
            const argErrors: Record<string, string> = {};
            const cap = async (k: string, fn: () => Promise<unknown>) => {
              try { await fn(); argErrors[k] = "OK"; } catch (e) { argErrors[k] = (e as { code?: string }).code ?? "ERR"; }
            };
            await cap("str", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)("com.example.App"));
            await cap("obj", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)({}));
            await cap("null", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(null));
            await cap("extra", () => (tea.isAccessibilityReady as (...a: unknown[]) => Promise<unknown>)(undefined, "x"));
            const undefOk = await (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(undefined);
            let launchFailed = false;
            try { await tea.openApp("com.example.Missing"); } catch { launchFailed = true; }
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), argErrors, undefOk, launchFailed });
          `,
        });
        expect(failedLaunchRun.isError, textOf(failedLaunchRun)).toBe(false);
        const failOut = textOf(failedLaunchRun);
        expect(failOut).toContain("hasMethod: true");
        expect(failOut).toContain("str: 'invalid_argument'");
        expect(failOut).toContain("obj: 'invalid_argument'");
        expect(failOut).toContain("null: 'invalid_argument'");
        expect(failOut).toContain("extra: 'invalid_argument'");
        expect(failOut).toContain("launchFailed: true");
        expect(server.sessions.getActive()?.pendingLaunchAppId).toBeNull();

        // Cold launch: openApp sets pendingLaunchAppId; unready ops fail fast with app_not_ready; non-selector ops stay usable
        readinessCalls.length = 0;
        treeTargets.length = 0;
        performCalls.length = 0;
        appReady = false;
        const coldStartBefore = Date.now();
        const coldRun = await tools.get("tea_run_code")!({
          description: "Verify cold-launch app_not_ready on tree/selector ops while screenshot/coords remain usable",
          code: `
            await tea.openApp("com.example.ColdApp");
            const r1 = await tea.isAccessibilityReady();
            const r2 = await tea.isAccessibilityReady();

            const notReadyCodes: Record<string, string> = {};
            const checkNotReady = async (name: string, fn: () => Promise<unknown>) => {
              try { await fn(); notReadyCodes[name] = "DID_NOT_THROW"; } catch (e) {
                const err = e as Error & { code?: string };
                notReadyCodes[name] = (err.code ?? "") + ":" + (err.message.includes("tea.isAccessibilityReady()") ? "hint" : "no-hint");
              }
            };
            await checkNotReady("uiTree", () => tea.uiTree());
            await checkNotReady("findElements", () => tea.findElements({ matchText: "Ready" }));
            await checkNotReady("clickSelector", () => tea.click({ matchText: "Ready" }));
            await checkNotReady("longPressSelector", () => tea.click({ matchText: "Ready", longPress: true }));
            await checkNotReady("swipeWithinSelector", () => tea.swipe({ direction: "up", within: { matchId: "list" } }));

            // Unblocked operations during cold launch
            const shot = await tea.screenshot();
            const coordClick = await tea.click([120, 240]);
            const rawInput = await tea.typeText("abc");
            const enterKey = await tea.pressKey("enter");
            inspect({ r1, r2, notReadyCodes, shotW: shot.width, coordOk: coordClick.dispatched, rawInputOk: rawInput.dispatched, enterOk: enterKey.dispatched });
          `,
        });
        const coldElapsedMs = Date.now() - coldStartBefore;
        expect(coldRun.isError, textOf(coldRun)).toBe(false);
        const coldOut = textOf(coldRun);
        expect(coldOut).toContain("ready: false");
        expect(coldOut).toContain("uiTree: 'app_not_ready:hint'");
        expect(coldOut).toContain("findElements: 'app_not_ready:hint'");
        expect(coldOut).toContain("clickSelector: 'app_not_ready:hint'");
        expect(coldOut).toContain("longPressSelector: 'app_not_ready:hint'");
        expect(coldOut).toContain("swipeWithinSelector: 'app_not_ready:hint'");
        expect(coldOut).toContain("shotW: 1179");
        expect(coldOut).toContain("coordOk: true");
        expect(coldOut).toContain("rawInputOk: true");
        expect(coldOut).toContain("enterOk: true");
        // Consecutive ready=false polls collapse in timeline: while raw trace.jsonl retains both calls
        expect(coldOut).toMatch(/isAccessibilityReady x2 ready=false \(\d+\.\ds\)/);
        expect(coldOut).not.toContain("uiTree throttle");
        expect(readinessCalls).toEqual(["com.example.ColdApp", "com.example.ColdApp"]);
        expect(treeTargets).toEqual(["com.example.ColdApp"]);
        // Unblocked ops did NOT send target_app and did NOT clear pendingLaunchAppId
        expect(performCalls.find((p) => p.op === "click_screen")?.body.target_app).toBeUndefined();
        expect(performCalls.find((p) => p.op === "type_text")?.body).toEqual({ text: "abc" });
        expect(server.sessions.getActive()?.pendingLaunchAppId).toBe("com.example.ColdApp");
        expect(server.sessions.getActive()?.lastUiTreeFinishedAtMs).toBeNull();
        expect(coldElapsedMs).toBeLessThan(2000);

        // App becomes ready: isAccessibilityReady() clears pendingLaunchAppId, updates currentApp, and immediate uiTree() has zero throttle delay
        appReady = true;
        readinessCalls.length = 0;
        treeTargets.length = 0;
        const readyRun = await tools.get("tea_run_code")!({
          description: "Verify ready: true clears pendingLaunchAppId and uiTree runs without throttle",
          code: `
            const rReady = await tea.isAccessibilityReady();
            const t0 = Date.now();
            const snap = await tea.uiTree();
            const treeMs = Date.now() - t0;
            // Rapid isAccessibilityReady() immediately after uiTree() must NOT trigger 500ms uiTree throttle
            const pollStart = Date.now();
            const rAfterTree1 = await tea.isAccessibilityReady();
            const rAfterTree2 = await tea.isAccessibilityReady();
            const pollMs = Date.now() - pollStart;
            inspect({ rReady, snapApp: snap.app, treeMs, pollMs, rAfterTree1, rAfterTree2 });
          `,
        });
        expect(readyRun.isError, textOf(readyRun)).toBe(false);
        const readyOut = textOf(readyRun);
        expect(readyOut).toContain("ready: true");
        expect(readyOut).toContain("snapApp: 'com.example.ColdApp'");
        expect(readyOut).toContain("isAccessibilityReady  ready=true (com.example.ColdApp)");
        expect(readyOut).not.toContain("uiTree throttle");
        expect(readyOut).not.toContain("minimum interval 500ms");
        // First call passed pendingLaunchAppId; subsequent calls after clear passed null; uiTree received undefined (2-arg call)
        expect(readinessCalls).toEqual(["com.example.ColdApp", null, null]);
        expect(treeTargets).toEqual([undefined]);
        expect(server.sessions.getActive()?.pendingLaunchAppId).toBeNull();

        // Verify trace.jsonl records isAccessibilityReady cleanly as type="observe" with `app`
        const traceRows = fs
          .readFileSync(path.join(tmp, traceFile), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const readyTraceRows = traceRows.filter((row) => row.op === "isAccessibilityReady");
        expect(readyTraceRows.length).toBeGreaterThanOrEqual(4);
        expect(readyTraceRows.every((row) => row.type === "observe")).toBe(true);
        expect(readyTraceRows.some((row) => (row.result as { ready?: boolean } | undefined)?.ready === false)).toBe(true);
        expect(readyTraceRows.some((row) => (row.result as { ready?: boolean } | undefined)?.ready === true && row.app === "com.example.ColdApp")).toBe(true);

        // Verify every alternative clearing path on iOS
        const activeSession = server.sessions.getActive()!;
        const clearPaths: Array<{ name: string; code: string }> = [
          { name: "uiTree", code: `await tea.openApp("com.example.A"); await tea.uiTree();` },
          { name: "findElements", code: `await tea.openApp("com.example.B"); await tea.findElements({ matchText: "Ready" });` },
          { name: "clickSelector", code: `await tea.openApp("com.example.C"); await tea.click({ matchText: "Ready" });` },
          { name: "swipeWithinSelector", code: `await tea.openApp("com.example.E"); await tea.swipe({ direction: "up", within: { matchId: "list" } });` },
          { name: "closeApp", code: `await tea.openApp("com.example.F"); await tea.closeApp("com.example.F");` },
          { name: "openUrl", code: `await tea.openApp("com.example.G"); await tea.openUrl("https://example.com");` },
          { name: "pressKeyHome", code: `await tea.openApp("com.example.H"); await tea.pressKey("home");` },
        ];
        for (const step of clearPaths) {
          const res = await tools.get("tea_run_code")!({
            description: `Verify ${step.name} clears pendingLaunchAppId`,
            code: step.code,
          });
          expect(res.isError, `${step.name}: ${textOf(res)}`).toBe(false);
          expect(activeSession.pendingLaunchAppId, `${step.name} should clear pendingLaunchAppId`).toBeNull();
        }
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("propagates helper warnings from click/longPress/swipe and ambiguous swipe({ within }) into ActionResult, trace.jsonl, and timeline:", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-warnings-"));
    const harness = createMockHarness();
    const clickWarning =
      'ambiguous: matched 2 elements (text="Submit"); acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended.';
    const longPressWarning =
      'ambiguous: matched 3 elements (label="Item"); acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended.';

    const basePerform = harness.provider.perform.bind(harness.provider);
    harness.provider.perform = async (c, op, body) => {
      if (op === "click_element") {
        harness.performs.push({ op, body });
        return JSON.stringify({ ok: true, detail: "clicked", warning: clickWarning });
      }
      if (op === "long_press") {
        harness.performs.push({ op, body });
        return JSON.stringify({ ok: true, detail: "long-pressed", warning: longPressWarning });
      }
      if (op === "find_elements") {
        harness.performs.push({ op, body });
        const sel = body.selector as { index?: number | null };
        if (sel?.index === 0) {
          return `[1080x2400 rotation=0]\n- RecyclerView id="list" [0,200][1080,1000]`;
        }
        return [
          "[1080x2400 rotation=0]",
          '- RecyclerView id="list" [0,200][1080,1000]',
          '- RecyclerView id="list" [0,1100][1080,1900]',
        ].join("\n");
      }
      return basePerform(c, op, body);
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify helper action warnings and swipe within ambiguity warning",
        workspace_root: tmp,
      });
      const traceMatch = /Trace log: ([^\n]+)/.exec(textOf(pre));
      expect(traceMatch).toBeTruthy();
      const traceFile = traceMatch![1]!.trim();

      const res = await tools.get("tea_run_code")!({
        description: "Verify warning propagation on click, longPress, and swipe within",
        code: `
          const cRes = await tea.click({ matchText: "Submit" });
          const lpRes = await tea.click({ matchLabel: "Item", longPress: true });
          const swAmbRes = await tea.swipe({ direction: "up", within: { matchId: "list" } });
          const swIdxRes = await tea.swipe({ direction: "up", within: { matchId: "list", matchIndex: 0 } });
          inspect({ cRes, lpRes, swAmbRes, swIdxRes });
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const out = textOf(res);

      // ActionResult.warning + timeline: [warning: ...]
      expect(out).toContain(`[warning: ${clickWarning}]`);
      expect(out).toContain(`[warning: ${longPressWarning}]`);
      expect(out).toContain(
        '[warning: ambiguous: matched 2 elements (id="list"); acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended.]',
      );
      // Explicit matchIndex produces NO warning
      expect(out).toMatch(/swIdxRes: \{ dispatched: true, detail: 'ok' \}/);

      // Verify trace.jsonl captures top-level warning without truncating at 120 chars
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const clickRow = traceRows.find((r) => r.op === "click" && r.warning === clickWarning);
      const longPressRow = traceRows.find((r) => r.op === "click" && r.warning === longPressWarning);
      const swipeAmbRow = traceRows.find(
        (r) => r.op === "swipe" && typeof r.warning === "string" && r.warning.includes("ambiguous: matched 2 elements"),
      );
      const swipeIdxRow = traceRows.find(
        (r) => r.op === "swipe" && r.warning === undefined,
      );
      expect(clickRow).toBeDefined();
      expect(longPressRow).toBeDefined();
      expect(swipeAmbRow).toBeDefined();
      expect(swipeIdxRow).toBeDefined();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces click timeoutMs 0..500ms default/clamp, platform-aware typeText 2nd-arg error, and rejects stray 2nd args on openApp/pressKey", async () => {
    for (const platform of ["android", "ios-simulator"] as const) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `tea-repl-args-${platform}-`));
      const harness = createMockHarness();
      const provider: DeviceProvider =
        platform === "android"
          ? harness.provider
          : {
              ...harness.provider,
              platform,
              capabilities: () => ({
                platform,
                supportedKeys: ["home", "enter", "backspace"],
                supportsAppEntry: false,
                supportsInputAppend: false,
              }),
            };
      const server = new TeaServer({
        sessions: new SessionManager(() => provider),
      });
      const tools = createDirectToolHandlers(server);

      try {
        await tools.get("preflight")!({
          platform,
          goal: `Verify selector click timeout and stray 2nd-arg guards on ${platform}`,
          workspace_root: tmp,
        });

        const res = await tools.get("tea_run_code")!({
          description: "Verify click timeout defaults/bounds and stray 2nd argument rejections",
          code: `
            await tea.click({ matchText: "Default" });
            await tea.click({ matchText: "Explicit", timeoutMs: 300 });
            await tea.click({ matchText: "ClampedHigh", timeoutMs: 2500 });
            await tea.click({ matchText: "ClampedLow", timeoutMs: -50 });

            const capture = async (fn: () => Promise<unknown>) => {
              try {
                await fn();
                return { code: "NO_ERROR", message: "" };
              } catch (err) {
                const e = err as Error & { code?: string };
                return { code: e.code ?? "NONE", message: e.message };
              }
            };

            const typeTextObjSecond = await capture(() => (tea.typeText as any)({ text: "a" }, {}));
            const openAppObjSecond = await capture(() => (tea.openApp as any)({ appId: "com.example.demo" }, {}));
            const pressKeyObjSecond = await capture(() => (tea.pressKey as any)({ key: "home" }, {}));
            inspect({ typeTextObjSecond, openAppObjSecond, pressKeyObjSecond });
          `,
        });

        expect(res.isError, textOf(res)).toBe(false);
        const clickTimeouts = harness.performs
          .filter((c) => c.op === "click_element")
          .map((c) => c.body.timeout_ms);
        expect(clickTimeouts).toEqual([0, 300, 500, 0]);

        const out = textOf(res);
        expect(out).toContain("typeTextObjSecond: {");
        expect(out).toContain("openAppObjSecond: {");
        expect(out).toContain("pressKeyObjSecond: {");
        expect(out.match(/code: 'invalid_argument'/g) ?? []).toHaveLength(3);

        if (platform === "android") {
          expect(out).toContain("tea.typeText(text, { append })");
          expect(out).toContain("tea.openApp(appId, { entry })");
        } else {
          expect(out).not.toContain("{ append }");
          expect(out).not.toContain("{ entry }");
          expect(out).toContain("tea.typeText(text)");
          expect(out).toContain("tea.openApp(appId)");
        }
        expect(out).toContain("tea.pressKey(key, { count })");
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
