import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AnrReport,
  type Connection,
  type CrashReport,
  DeviceError,
  type DeviceOp,
  type DeviceProvider,
  type EnvBaseline,
  type PrepareResult,
  type TargetPlatform,
  type TransientWaitResult,
  type UiSignals,
  type WatchdogReport,
} from "../src/device/types.js";
import type { JevService } from "../src/jev/service.js";
import { extractExpandedWindows, sanitizeTraceValue } from "../src/kernel.js";
import type { AppInfo } from "../src/reply.js";
import { ReplWorkerClient } from "../src/repl/worker-client.js";
import { TeaServer } from "../src/server.js";
import { SessionManager } from "../src/session.js";
import { createDirectToolHandlers, connectInMemoryMcpClient } from "./helpers/tea-tools.js";
import { simpleTimelineEvent, type TimelineEvent } from "../src/timeline.js";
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
  treeArgs: Array<{
    system: boolean;
    opts?: { includeInvisible?: boolean; windows?: readonly string[] };
  }>;
  displayMetricsCalls: number;
  displayMetrics: { width: number; height: number } | null;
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

function buttonTree(...refs: string[]): string {
  const rows = refs.map((ref, i) => `d0 ${ref} Button [0,${i * 100}][200,${i * 100 + 80}]`);
  return ["[1080x2400 rotation=0]", ...rows].join("\n");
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
    treeArgs: [],
    displayMetricsCalls: 0,
    displayMetrics: { width: 1080, height: 2400 },
    readOrder: [],
    currentPage: "com.demo/.MainActivity",
    pageSequence: [],
    pageIdx: 0,
    trees: [
      '[1080x2400 rotation=0]\n- RecyclerView [0,100][1080,2200]\n  - @welc01 TextView text="Welcome" clickable [40,120][400,220]',
    ],
    treeIdx: 0,
    findResults: [
      JSON.stringify({
        ok: true,
        bounds: { left: 40, top: 400, right: 300, bottom: 500 },
        detail: "resolved Target",
      }),
    ],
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
      supportsElementRef: true,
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
    async displayMetrics(): Promise<{ width: number; height: number } | null> {
      state.displayMetricsCalls += 1;
      return state.displayMetrics;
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
    async tree(_c, system, opts): Promise<{ tree: string }> {
      state.treeCalls += 1;
      state.treeArgs.push({ system: Boolean(system), opts });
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
      return { tree: state.trees[idx]! };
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
      if (op === "resolve_target") {
        const idx = Math.min(state.findIdx, state.findResults.length - 1);
        if (state.findResults.length > 1 && state.findIdx < state.findResults.length - 1) {
          state.findIdx += 1;
        }
        const res = state.findResults[idx]!;
        if (res.startsWith("__ERR__:")) {
          throw DeviceError.command(res.slice("__ERR__:".length));
        }
        if (res === "") {
          throw DeviceError.failure("element_not_found", "Element has no visible area.");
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

describe("TeaKernel & isolated persistent REPL runtime", () => {
  it("keeps script and action failures in the body with their original inspect images and trace", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-run-failures-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const conn = await connectInMemoryMcpClient(server);
    const run = (code: string) => conn.client.callTool({
      name: "tea_run_code", arguments: { description: "Check execution status", code },
    });
    try {
      const missing = await run("await tea.uiTree()");
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toContain("[session_missing]");
      const pre = await conn.client.callTool({
        name: "preflight",
        arguments: { platform: "android", workspace_root: tmp, goal: "Verify failure evidence" },
      });
      expect(pre.isError, textOf(pre)).not.toBe(true);
      const { runDir } = server.sessions.requireActive();
      const syntax = await run("const broken = ;");
      expect(syntax.isError).toBe(false);
      expect(textOf(syntax)).toMatch(/^status: error .*\nerror: Syntax error/);
      const shot = await makePngBytes(h.shotShade);
      vi.spyOn(h.provider, "perform").mockRejectedValueOnce(
        DeviceError.failure("no_focus", "Field lost focus"),
      );
      vi.spyOn(h.provider, "openUrl").mockRejectedValueOnce(DeviceError.actionRejected("refused"));
      const cases = [
        ["throw new TypeError('script failed')", "TypeError: script failed"],
        ["throw {code:'device_unreachable', origin:'host', message:'user code'}", "[device_unreachable] user code"],
        ["await (await tea.uiTree()).find(n => n.ref).typeText('sample')", "[no_focus]"],
        ["await tea.openUrl('demo://missing')", "[command_failed]"],
        ["await tea.pressKey('not_a_key')", "[invalid_argument]"],
      ] as const;
      for (const [code, expected] of cases) {
        const res = await run(`inspect(await tea.screenshot()); ${code}`);
        expect(res.isError, textOf(res)).toBe(false);
        expect(textOf(res)).toMatch(/^status: error .*\nerror: /);
        expect(textOf(res)).toContain(expected);
        expect(textOf(res)).toContain("timeline:");
        expect(res.content.filter(b => b.type === "image")).toEqual([
          { type: "image", mimeType: "image/png", data: shot.toString("base64") },
        ]);
      }
      const ends = fs.readFileSync(runDir.tracePath(), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.type === "run_code_end");
      expect(ends).toHaveLength(cases.length + 1);
      expect(ends[0]).toMatchObject({ ok: false, error: expect.stringContaining("Syntax error") });
      for (const [i, [, message]] of cases.entries()) {
        expect(ends[i + 1]).toMatchObject({
          ok: false,
          error: expect.stringContaining(message),
          inspected_images: [`shots/${String(i + 1).padStart(4, "0")}-screenshot.png`],
        });
      }
    } finally {
      await conn.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("classifies the original RPC failure even after a script edits or replaces the error", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-run-origin-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    const run = (code: string) => tools.get("tea_run_code")!({ description: "Check origin", code });
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Classify failures" });
      const open = vi.spyOn(h.provider, "openUrl");
      const call = "await tea.openUrl('demo://missing')";
      for (const code of [
        "device_unreachable", "device_locked", "authentication_failed", "helper_setup_required",
        "command_failed", "screenshot_failed", "vision_error", "timeout", "internal",
      ] as const) {
        open.mockRejectedValueOnce(DeviceError.failure(code, "refused"));
        const res = await run(call);
        expect(res.isError, code).toBe(true);
        expect(textOf(res)).toMatch(/^status: error .*\nerror: /);
        expect(textOf(res)).toContain(`[${code}]`);
      }
      const key = vi.spyOn(h.provider, "pressKey");
      key.mockRejectedValueOnce(DeviceError.failure("key_failed", "key rejected"));
      const keyRejected = await run("await tea.pressKey('back')");
      expect(keyRejected.isError).toBe(false);
      expect(textOf(keyRejected)).toContain("error: [key_failed]");
      key.mockRejectedValueOnce(new DeviceError("command", "key_failed", "key rejected"));
      const keyTransport = await run("await tea.pressKey('back')");
      expect(keyTransport.isError).toBe(true);
      expect(textOf(keyTransport)).toContain("error: [key_failed]");
      open.mockRejectedValueOnce(DeviceError.command("refused"));
      const rethrown = await run(`try {${call}} catch(e) { e.code='no_focus'; e.origin='script'; throw e; }`);
      expect(rethrown.isError).toBe(true);
      expect(textOf(rethrown)).toContain("[command_failed]");
      open.mockRejectedValueOnce(DeviceError.unreachable("offline"));
      const replaced = await run(`try {${call}} catch(e) { throw { ...e, code:'timeout', origin:'rpc', message:'new error' }; }`);
      expect(replaced.isError).toBe(false);
      expect(textOf(replaced)).toContain("error: [timeout] new error");
      const recovered = await run("inspect('still running')");
      expect(recovered.isError).toBe(false);
      expect(textOf(recovered)).toMatch(/^status: ok /);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps a worker startup failure at the tool layer even if its code matches an action", async () => {
    const server = new TeaServer();
    const start = vi.spyOn(ReplWorkerClient.prototype, "ensureWorker")
      .mockRejectedValueOnce(Object.assign(new Error("startup failed"), { code: "no_focus" }));
    try {
      const result = await server.repl.runCode({ description: "Startup failure", code: "inspect(1)" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^status: error .*\nerror: \[no_focus\] startup failed/);
    } finally {
      start.mockRestore();
      await server.dispose();
    }
  });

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
      // Capabilities are available before preflight.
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

      // preflight with no unclosed prior session clears offline REPL vars and stays compact (does NOT embed full API manual)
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
        description: "Check offline isolation and capture tree",
        code: `
          const { page, tree, savedPath } = await tea.uiTree();
          const hasTag = typeof cachedTag !== "undefined";
          function fmt(s: string): string { return s.toUpperCase(); }
          inspect({ hasTag, page, hasSavedPath: Boolean(savedPath), len: fmt("ok").length });
        `,
      });
      expect(r1.isError).toBe(false);
      expect(textOf(r1)).toContain("hasTag: false");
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
      expect(r2.isError).toBe(false);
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
      expect(badEnum.isError).toBe(false);
      expect((badEnum.content[0] as { text: string }).text).toContain("enum");

      const badRet = await tools.get("tea_run_code")!({
        description: "Reject top level return",
        code: `if (true) return;`,
      });
      expect(badRet.isError).toBe(false);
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
      expect(shotText1).toMatch(
        new RegExp(`screenshot\\s+${mainRunRel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/shots/0001-screenshot\\.png \\(1080x2400\\)  \\d+\\.\\ds`),
      );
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

      // 2. node click, pixel and percent points, visual centers, cross-turn fastFindByImage, anti-forgery, typeText + unified timeline
      const pollsBeforeAct = harness.pollSystemCalls.length;
      const actRes = await tools.get("tea_run_code")!({
        description: "Click a node and points, including cross-turn visual centers",
        code: `
          const cRes = await snapOnly.byRef("@welc01").click();
          const coordRes = await tea.click([200, 500], { description: "Join button" });
          const coordObjRes = await tea.click([50, 50], { unit: "percent", durationMs: 700 });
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
          const vRes = await tea.click(batchRes.sendBtn.bounds.center);
          const vHoldRes = await tea.click(quickBtn.bounds.center, { durationMs: 700 });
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
          const inputNode = snapOnly.byRef("@welc01");
          const iRes = await inputNode.typeText("hello");
          const iClearRes = await inputNode.typeText("");
          const iAppendRes = await inputNode.typeText(" world", { append: true });
          let untargetedTypeCode = "";
          let untargetedTwoArgMsg = "";
          let untargetedZeroArgMsg = "";
          try {
            await tea.typeText("hello");
          } catch (e) {
            untargetedTypeCode = (e as { code?: string }).code ?? "";
          }
          try {
            await (tea.typeText as any)("hello", { append: true });
          } catch (e) {
            untargetedTwoArgMsg = String(e);
          }
          try {
            await (tea.typeText as any)();
          } catch (e) {
            untargetedZeroArgMsg = String(e);
          }
          let legacyObjTypeCode = "";
          try {
            await (inputNode.typeText as any)({ text: "obj", append: false });
          } catch (e) {
            legacyObjTypeCode = (e as { code?: string }).code ?? "";
          }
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
            untargetedTypeCode,
            untargetedTwoArgMsg,
            untargetedZeroArgMsg,
            legacyObjTypeCode,
            inputDispatched: iRes.dispatched && iClearRes.dispatched && iAppendRes.dispatched,
            hasExtraFields: "inputMethod" in iRes || "executionPath" in iRes,
            hasLegacyInputText: "inputText" in tea,
            hasReadTimeline: "readTimeline" in tea,
          });
        `,
      });
      expect(actRes.isError).toBe(false);
      const actText = textOf(actRes);
      expect(actText).toContain("untargetedTwoArgMsg:");
      expect(actText).toContain("Android requires node.typeText(text, opts?)");
      expect(actText).not.toContain("on iOS");
      expect(actText).toContain("cDispatched: true");
      expect(actText).toContain("coordDispatched: true");
      expect(actText).toContain("coordObjDispatched: true");
      expect(actText).toContain("vDispatched: true");
      expect(actText).toContain("vHoldDispatched: true");
      expect(actText).toContain("missingClickCode: 'invalid_argument'");
      expect(actText).toContain("refusedClickCode: 'invalid_argument'");
      expect(actText).toContain("forgedCode: 'invalid_argument'");
      expect(actText).toContain("untargetedTypeCode: 'invalid_argument'");
      expect(actText).toContain("legacyObjTypeCode: 'invalid_argument'");
      expect(actText).toContain("inputDispatched: true");
      expect(actText).toContain("hasExtraFields: false");
      expect(actText).toContain("hasLegacyInputText: false");
      expect(actText).toContain("hasReadTimeline: false");
      const typeTextCalls = harness.performs.filter((p) => p.op === "type_text");
      expect(typeTextCalls.map((p) => p.body)).toEqual([
        { ref: "@welc01", text: "hello", append: false },
        { ref: "@welc01", text: "", append: false },
        { ref: "@welc01", text: " world", append: true },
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
        description: "point (540,1200)",
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[3]?.body).toMatchObject({
        x: 540,
        y: 1200,
        duration_ms: 700,
        description: "point (540,1200)",
        expected_width: 1080,
        expected_height: 2400,
      });
      // finalizeRun polls once; unified timeline includes action ok/duration & fastFindByImage summaries
      expect(harness.pollSystemCalls.length - pollsBeforeAct).toBe(1);
      expect(actText).toMatch(/>>> click\("@welc01"\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/>>> click\(200,500\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/>>> click\(50,50%, durationMs=700\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/fastFindByImage\s+present \(540,1200\) {2}\d+\.\ds/);
      expect(actText).toMatch(/fastFindByImage\s+sendBtn=\(540,1200\), missingBtn=absent, refusedBtn=refused {2}\d+\.\ds/);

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

      // 3. Separate tea.scroll (steady zero-inertia, hold_end: true, 50..2000ms adaptive) vs tea.swipe (natural inertia, hold_end: false, 50..1000ms default 250ms)
      harness.performs.length = 0;
      harness.findResults = [
        JSON.stringify({
          ok: true,
          bounds: { left: 0, top: 300, right: 1080, bottom: 620 },
          detail: "resolved carousel",
        }),
      ];
      harness.findIdx = 0;
      const swipeTestRes = await tools.get("tea_run_code")!({
        description: "Test tea.scroll vs tea.swipe modes, hold_end, and duration bounds",
        code: `
          const caps = await tea.getCapabilities();
          await tea.scroll({ direction: "up" }); // 1080x2400 -> x=648, y1=1800, y2=600, dist=1200 -> 900ms, hold_end=true
          await tea.scroll({ direction: "left", within: "@slide1", distance: 70 }); // y=460, x1=918, x2=162, dist=756 -> 800ms, hold_end=true
          await tea.scroll({ direction: "down", within: { left: 10, top: 20, right: 90, bottom: 50, unit: "percent" }, distance: 50 }); // box [108,480][972,1200], x=626, span=360, cy=840 -> y1=660, y2=1020 -> 550ms, hold_end=true
          await tea.scroll({ from: [100, 500], to: [100, 300] }); // dist=200 -> 350ms, hold_end=true
          await tea.scroll({ from: [50, 80], to: [50, 20], unit: "percent", durationMs: 1200 }); // 540,1920 -> 540,480, hold_end=true
          await tea.swipe({ direction: "up" }); // default 250ms, hold_end=false
          await tea.swipe({ from: [50, 80], to: [50, 20], unit: "percent", durationMs: 600 }); // 540,1920 -> 540,480, hold_end=false
          let legacyCode = "";
          try {
            await tea.swipe({ direction: "up", distancePct: 0.5 } as unknown as { direction: "up" });
          } catch (e) {
            legacyCode = (e as { code?: string }).code ?? "";
          }
          let swipeTooSlowMsg = "";
          try {
            await tea.swipe({ direction: "up", durationMs: 1200 });
          } catch (e) {
            swipeTooSlowMsg = (e as Error).message;
          }
          let scrollTooSlowMsg = "";
          try {
            await tea.scroll({ direction: "up", durationMs: 2500 });
          } catch (e) {
            scrollTooSlowMsg = (e as Error).message;
          }
          inspect({
            hasScrollMethod: caps.methods.includes("scroll"),
            hasSwipeMethod: caps.methods.includes("swipe"),
            legacyCode,
            swipeTooSlowMsg,
            scrollTooSlowMsg,
          });
        `,
      });
      expect(swipeTestRes.isError, textOf(swipeTestRes)).toBe(false);
      const swipeOut = textOf(swipeTestRes);
      expect(swipeOut).toContain("hasScrollMethod: true");
      expect(swipeOut).toContain("hasSwipeMethod: true");
      expect(swipeOut).toContain("legacyCode: 'invalid_argument'");
      expect(swipeOut).toMatch(/swipeTooSlowMsg:[\s\S]*durationMs[\s\S]*1000/);
      expect(swipeOut).toMatch(/scrollTooSlowMsg:[\s\S]*durationMs[\s\S]*2000/);
      expect(swipeOut).toContain(">>> scroll(up)");
      expect(swipeOut).toContain(">>> swipe(up)");
      const swipeCalls = harness.performs.filter((p) => p.op === "swipe");
      expect(swipeCalls).toHaveLength(7);
      expect(swipeCalls[0]?.body).toEqual({ x1: 648, y1: 1800, x2: 648, y2: 600, duration: 900, hold_end: true });
      expect(swipeCalls[1]?.body).toEqual({ x1: 918, y1: 460, x2: 162, y2: 460, duration: 800, hold_end: true });
      expect(swipeCalls[2]?.body).toEqual({ x1: 626, y1: 660, x2: 626, y2: 1020, duration: 550, hold_end: true });
      expect(swipeCalls[3]?.body).toEqual({ x1: 100, y1: 500, x2: 100, y2: 300, duration: 350, hold_end: true });
      expect(swipeCalls[4]?.body).toEqual({ x1: 540, y1: 1920, x2: 540, y2: 480, duration: 1200, hold_end: true });
      expect(swipeCalls[5]?.body).toEqual({ x1: 648, y1: 1800, x2: 648, y2: 600, duration: 250, hold_end: false });
      expect(swipeCalls[6]?.body).toEqual({ x1: 540, y1: 1920, x2: 540, y2: 480, duration: 600, hold_end: false });

      // 3b. Objective multi-window headers parse without overlay or throttle reminder when unthrottled
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now() - 1000;
      harness.trees = [
        '[1080x2400 rotation=0]\n[window type=app layer=7 bounds=[120,1400][960,2100] focused]\n- FrameLayout [120,1400][960,2100]\n  - TextView text="Share" clickable [160,1500][400,1600]\n[window type=app layer=1 bounds=[0,0][1080,2400]]\n- FrameLayout [0,0][1080,2400]\n  - TextView text="Behind" [0,0][200,100]',
      ];
      harness.treeIdx = 0;
      const multiWinRes = await tools.get("tea_run_code")!({
        description: "Observe objective window headers without overlay reminder",
        code: `const snap = await tea.uiTree(); inspect(snap.windows.length);`,
      });
      expect(multiWinRes.isError).toBe(false);
      const multiWinText = textOf(multiWinRes);
      expect(multiWinText).toContain("inspect               2");
      expect(multiWinText).not.toContain("<system-reminder>");
      expect(multiWinText).not.toContain("partial overlay window");

      // Restore normal tree
      harness.trees = [
        '[1080x2400 rotation=0]\n- RecyclerView [0,100][1080,2200]\n  - @welc01 TextView text="Welcome" clickable [40,120][400,220]',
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
          const res = await (await tea.uiTree()).byRef("@welc01").click();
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
      expect(remText.split("<system-reminder>")[1]).toContain("Never silently restart the app to hide it.");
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

      // 6. Landing preserves run evidence and resets the REPL.
      const mainRunAbs = path.join(tmp, mainRunRel);
      const mainRunId = path.posix.basename(mainRunRel);
      const preMainText = textOf(preMain);
      expect(preMainText).toContain(`run_id: ${mainRunId}`);
      expect(preMainText).toMatch(/started_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);

      const refMid = await tools.get("tea_get_api_reference")!({});
      expect(refMid.isError).not.toBe(true);

      await server.repl.reset();

      const transpileErr = await tools.get("tea_run_code")!({
        description: "Trigger transpile error for trace verification",
        code: `import x from "y";`,
      });
      expect(transpileErr.isError).toBe(false);

      harness.findResults = [
        JSON.stringify({
          ok: true,
          bounds: { left: 40, top: 400, right: 300, bottom: 500 },
          detail: "resolved Welcome",
        }),
      ];
      harness.findIdx = 0;

      const fullTraceBatch = await tools.get("tea_run_code")!({
        description: "Exercise remaining action, observe, and vision methods",
        code: `
          const beforeLanding = "cleared-on-landing";
          await tea.getCapabilities();
          await tea.listApps({ query: "Demo" });
          await tea.setClipboard("trace clip");
          await tea.swipe({ direction: "up" });
          await tea.swipe({ from: [100, 800], to: [100, 300] });
          await tea.pressKey("enter");
          const traceShot = await tea.screenshot();
          await tea.fastFindByImage(traceShot, "Search icon");
          await new Promise<void>((r) => setTimeout(r, 10));
          inspect("all-categories-done", beforeLanding);
        `,
      });
      expect(fullTraceBatch.isError).toBe(false);
      const fullTraceText = textOf(fullTraceBatch);
      // Excluded calls do not clutter timeline; device calls do
      expect(fullTraceText).not.toContain("getCapabilities");
      expect(fullTraceText).not.toContain("listApps");
      expect(fullTraceText).toContain("fastFindByImage");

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
      expect(landText).toContain("device: MOCK-01");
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
      const closing = landText.slice(landText.indexOf("<system-reminder>"));
      for (const entry of ["trace.jsonl", "shots/", "trees/", "logs/"]) {
        expect(closing).toContain(`${mainRunRel}/${entry}`);
      }
      expect(landText).not.toMatch(/TEA Skill|result\.md|App Map/);
      expect(landText).not.toContain("check_archive.py");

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
        "event",
        "run_code_end",
        "tool",
        "session_end",
      ]) {
        expect(traceTypes.has(expectedType), `missing trace type ${expectedType}`).toBe(true);
      }
      expect(traceRows.some((r) => r.type === "event" && r.kind === "crash" && r.log === "logs/crash-0001.log")).toBe(true);
      expect(traceRows.some((r) => r.type === "tool" && r.op === "tea_get_api_reference")).toBe(true);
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

      // 1. Capabilities expose fastFindByImage/swipe/openUrl/setClipboard/pressKey and exclude removed legacy methods;
      //    uiTree() returns a hydrated queryable snapshot directly and parent is non-enumerable
      const parseAndCaps = await tools.get("tea_run_code")!({
        description: "Verify capabilities and hydrated uiTree snapshot inside tea_run_code",
        code: `
          const caps = await tea.getCapabilities();
          const raw = await tea.uiTree();
          const welcome = raw.find((n) => n.text === "Welcome");
          const welcomeByQuery = raw.find({ matchText: "welcome", matchMode: "exact" });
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
            hasFindElements: caps.methods.includes("findElements"),
            hasTeaParseTreeMethod: caps.methods.includes("parseTree"),
            teaParseTreeType: typeof (tea as unknown as { parseTree?: unknown }).parseTree,
            globalParseTreeType: typeof (globalThis as { parseTree?: unknown }).parseTree,
            teaFindElementsType: typeof (tea as unknown as { findElements?: unknown }).findElements,
            width: raw.width,
            height: raw.height,
            strRoots: raw.roots.length,
            welcomeMatch: welcome === welcomeByQuery,
            welcomeDepth: welcome?.depth,
            parentTag: welcome?.parent?.tag,
            clickable: welcome?.clickable,
            center: welcome?.bounds?.center,
          });
          inspect(raw);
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
      expect(parseCapsText).toContain("hasFindElements: false");
      expect(parseCapsText).toContain("hasTeaParseTreeMethod: false");
      expect(parseCapsText).toContain("teaParseTreeType: 'undefined'");
      expect(parseCapsText).toContain("globalParseTreeType: 'undefined'");
      expect(parseCapsText).toContain("teaFindElementsType: 'undefined'");
      expect(parseCapsText).toContain("width: 1080");
      expect(parseCapsText).toContain("welcomeMatch: true");
      expect(parseCapsText).toContain("welcomeDepth: 1");
      expect(parseCapsText).toContain("parentTag: 'RecyclerView'");
      expect(parseCapsText).toContain("clickable: true");
      expect(parseCapsText).not.toContain("[Circular]");
      expect(parseCapsText).not.toContain("roots:");
      expect(parseCapsText).not.toContain("windows:");

      // 2. JS swipe-poll loop does NOT call provider.page() on repeat reads
      const pageCallsBeforeNoopOps = harness.pageCalls;
      const noPageRes = await tools.get("tea_run_code")!({
        description: "Verify swipe avoids extra page() calls",
        code: `
          await tea.swipe({ direction: "up", distance: 40 });
          inspect({ ok: true });
        `,
      });
      expect(noPageRes.isError).toBe(false);
      expect(harness.pageCalls).toBe(pageCallsBeforeNoopOps);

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
          const doneNode = snap.find((n) => n.text === "Done");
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
          const u2 = await tea.openUrl("myapp://profile/42");
          const p1 = await tea.setClipboard("hello world");
          const p2 = await tea.setClipboard("second");
          const kPaste = await tea.pressKey("paste");
          const kHome = await tea.pressKey("home");
          await tea.sleep(15);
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

      // 6. Only the snapshot carries a nullable page. Capabilities and screenshots omit it.
      harness.currentPage = null;
      harness.trees = ['[1080x2400 rotation=0]\n- TextView text="SystemBlank" [0,0][100,100]'];
      harness.treeIdx = 0;
      const pageSpy = vi.spyOn(harness.provider, "page");
      const nullPageRes = await tools.get("tea_run_code")!({
        description: "Verify null page propagation and pure screenshot handle without page/app",
        code: `
          const tNull = await tea.uiTree();
          const capsNull = await tea.getCapabilities();
          const shotNull = await tea.screenshot();
          const foundNull = await tea.fastFindByImage(shotNull, "blank button");
          inspect({
            tPage: tNull.page,
            capsHasPage: "currentPage" in capsNull,
            capsHasApp: "currentApp" in capsNull,
            shotHasPage: "page" in shotNull,
            shotHasApp: "app" in shotNull,
            shotKeys: Object.keys(shotNull).sort(),
            foundPresent: foundNull.present,
          });
          inspect(shotNull);
        `,
      });
      expect(nullPageRes.isError).toBe(false);
      // Only uiTree() (plain string fallback) called provider.page(); screenshot() did NOT
      expect(pageSpy).toHaveBeenCalledTimes(1);
      pageSpy.mockRestore();
      const nullOut = textOf(nullPageRes);
      expect(nullOut).toContain("tPage: null");
      expect(nullOut).toContain("capsHasPage: false");
      expect(nullOut).toContain("capsHasApp: false");
      expect(nullOut).toContain("shotHasPage: false");
      expect(nullOut).toContain("shotHasApp: false");
      expect(nullOut).toContain("[ 'format', 'height', 'savedPath', 'width' ]");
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
          const testNode = (await tea.uiTree()).find(n => n.ref);
          const cases: Array<[string, () => Promise<unknown>]> = [
            ["node_map", () => testNode.click(new Map([["durationMs",800]]))],
            ["point_date", () => tea.click([2,4],new Date())],
            ["drag_regex", () => tea.drag([2,4],[4,8],/options/)],
            ["vision_reserved", () => tea.fastFindByImage({shot,targets:{["__proto__"]:"one",safe:"two"}})],
            ["node_extra", () => testNode.click({},undefined)],
            ["node_removed", () => testNode.click({longPress:true})],
            ["point_extra", () => tea.click([1,2], {},undefined)],
            ["gesture_extra", () => tea.scroll({direction:"up"},{within:undefined})],
            ["uiTree_extra", () => tea.uiTree({},undefined)],
            ["wait_extra", () => tea.waitFor(()=>null,{timeoutMs:100},undefined)],
            ["dims", () => tea.click([1,2],{expectedWidth:0.1,expectedHeight:0.1})],
            ["target_keys", () => tea.fastFindByImage({shot,targets:{a:"left"," a ":"right"}})],
            ["listApps_snake", () => tea.listApps({ include_system_apps: true } as any)],
            ["openApp_alias", () => tea.openApp({ pkg: "com.demo" } as any)],
            ["openApp_retired_package", () => tea.openApp({ package: "com.demo" } as any)],
            ["openApp_empty", () => tea.openApp("")],
            ["closeApp_alias", () => tea.closeApp({ package: "com.demo" } as any)],
            ["openUrl_empty", () => tea.openUrl("")],
            ["uiTree_snake", () => tea.uiTree({ include_system_ui: true } as any)],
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
          ];
          const results: Record<string, { code: string; hasUnrecognized: boolean }> = {};
          for (const [name, fn] of cases) {
            try {
              await fn();
              results[name] = { code: "DID_NOT_THROW", hasUnrecognized: false };
            } catch (err) {
              const e = err as Error & { code?: string };
              results[name] = {
                code: e.code ?? "NO_CODE",
                hasUnrecognized:
                  e.message.includes("Unrecognized option(s):") || e.message.includes("Allowed keys:"),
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
      const results = JSON.parse(jsonMatch![1]!) as Record<string, { code: string; hasUnrecognized: boolean }>;

      for (const [name, entry] of Object.entries(results)) {
        expect(entry.code, `expected invalid_argument for ${name}`).toBe("invalid_argument");
      }
      for (const unknownCase of [
        "listApps_snake",
        "uiTree_snake",
        "click_coord_typo",
        "swipe_fromX",
        "swipe_distancePct",
        "swipe_unknown",
        "fastFind_snake",
        "fastFind_unknown",
      ]) {
        expect(results[unknownCase]?.hasUnrecognized, `expected Unrecognized option(s) hint for ${unknownCase}`).toBe(true);
      }

      expect(harness.performs).toHaveLength(0);
      const land = await tools.get("landing")!({ reason: "completed", note: "Plan A verified" });
      expect(land.isError).not.toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("runs independent Android tree and page reads together and drains both before the next operation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-parallel-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Parallel reads" });
      const order: string[] = [];
      const tree = h.provider.tree.bind(h.provider);
      h.provider.tree = async (...args) => {
        order.push("tree");
        await Promise.resolve();
        order.push("capture");
        return tree(...args);
      };
      h.provider.page = async () => {
        order.push("page");
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("foreground");
        return "example/.Screen";
      };
      server.kernel.uiTreeMinIntervalMs = 0;
      expect(await server.kernel.uiTree()).toMatchObject({ page: "example/.Screen" });
      expect(order).toEqual(["tree", "page", "capture", "foreground"]);
      order.length = 0;
      h.failNextTree = true;
      const first = server.kernel.uiTree();
      const second = server.kernel.uiTree();
      await expect(first).rejects.toThrow("mock tree failure");
      await second;
      expect(order).toEqual(["tree", "page", "capture", "foreground", "tree", "page", "capture", "foreground"]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(["android", "ios-simulator"] as const)(
    "waitFor validates options before RPC and preserves the default node result on %s",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-options-"));
      const h = createMockHarness();
      h.trees = [buttonTree("@abc123")];
      const provider = { ...h.provider, platform };
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({ platform, workspace_root: tmp, goal: "Check wait options" });
        const invoke = vi.spyOn(server.kernel, "invoke");
        const before = h.pageCalls;
        const invalid = await tools.get("tea_run_code")!({
          description: "Reject invalid options locally",
          code: `
            const bad = [undefined, null, 1, "true",
              ...[[], new Date(), new Map(), /abc/].map(x => Object.assign(x, { timeoutMs: 1000 })),
              new (class { timeoutMs = 1000 })(), Object.create({ timeoutMs: 1000 }),
              { timeoutMs: 1000, extra: true }, { timeoutMs: 1000, [Symbol()]: true },
              Object.defineProperty({ timeoutMs: 1000 }, "extra", { value: true }),
              ...[null, 1, "true", {}, []].map(includeSnapshot => ({ timeoutMs: 1000, includeSnapshot })),
              ...[null, 1, "true", {}, []].map(optional => ({ timeoutMs: 1000, optional }))];
            for (const options of bad) {
              try { await tea.waitFor(s => s.roots[0], options); }
              catch (e) { if (e.code === "invalid_argument") continue; throw e; }
              throw Error("accepted invalid options");
            }
          `,
        });
        expect(invalid.isError, textOf(invalid)).toBe(false);
        expect(invoke).not.toHaveBeenCalled();
        expect(h.treeCalls).toBe(0);
        expect(h.pageCalls).toBe(before);
        expect(h.performs).toHaveLength(0);
        server.kernel.uiTreeMinIntervalMs = 0;
        const legacy = await tools.get("tea_run_code")!({
          description: "Return the selected node by default",
          code: `
            for (const opts of [{}, { includeSnapshot: false }, { includeSnapshot: undefined }]) {
              let selected;
              const result = await tea.waitFor(s => selected = s.roots[0], { timeoutMs: 2000, ...opts });
              if (result !== selected || result.ref !== "@abc123") throw Error("changed default return");
            }
          `,
        });
        expect(legacy.isError, textOf(legacy)).toBe(false);
        expect(h.treeCalls).toBe(3);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(["android", "ios-simulator"] as const)(
    "waitFor includeSnapshot shares the matching %s tree and preserves selector errors",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-match-"));
      const h = createMockHarness();
      const ready = '[200x300 rotation=0]\nd0 @abc123 Button text="Ready" [0,0][50,40]';
      h.trees = [ready.replace("Ready", "Busy"), ready];
      const provider: DeviceProvider = {
        ...h.provider, platform,
        async tree(...args) {
          return { ...await h.provider.tree(...args), page: "example.app" };
        },
      };
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({ platform, workspace_root: tmp, goal: "Check matching frame" });
        server.kernel.uiTreeMinIntervalMs = 0;
        const { runDir } = server.sessions.requireActive();
        const result = await tools.get("tea_run_code")!({
          description: "Query the matching frame and reject its nodes in later waits",
          code: `
            const frames = [];
            const options = { timeoutMs: 2000, includeSnapshot: true };
            const { node, snapshot } = await tea.waitFor(s => {
              if ("savedPath" in s) throw Error("premature savedPath");
              frames.push(s);
              return s.find({ matchText: "Ready" });
            }, options);
            if (frames.length !== 2 || frames.some(s => "savedPath" in s)) throw Error("changed callback view");
            if (!Object.isFrozen(snapshot) || snapshot.roots !== frames[1].roots ||
                snapshot.find(n => n === node) !== node || snapshot.byRef("@abc123") !== node ||
                snapshot.width !== 200 || snapshot.${platform === "android" ? "page" : "app"} !== "example.app" ||
                snapshot.diff(frames[1].tree) !== "[diff unchanged]" ||
                !snapshot.diff(frames[0].tree).includes("Ready")) throw Error("wrong snapshot");
            inspect(snapshot.savedPath, node.text);
            let stale;
            try { await tea.waitFor(() => snapshot.roots[0], options); } catch (e) { stale = e.code; }
            if (stale !== "invalid_argument") throw Error("accepted previous node");
            const original = new Error("original selector error");
            let caught;
            try { await tea.waitFor(() => { throw original; }, options); } catch (e) { caught = e; }
            if (caught !== original) throw Error("lost original error");
          `,
        });
        expect(result.isError, textOf(result)).toBe(false);
        const rows = fs.readFileSync(runDir.tracePath(), "utf8").trim().split("\n")
          .map(line => JSON.parse(line)).filter(row => row.op === "waitFor");
        expect(rows).toHaveLength(3);
        expect(rows[0]).toMatchObject({
          tree: "trees/0001-uitree.txt", result: { polls: 2, matched: true, timedOut: false },
        });
        expect(textOf(result)).toContain(`${runDir.relative}/${rows[0].tree}`);
        expect(fs.readFileSync(path.join(runDir.absPath(), rows[0].tree), "utf8")).toBe(ready);
        expect(rows[1].error_code).toBe("invalid_argument");
        expect(rows[2].error_msg).toBe("original selector error");
        expect(h.treeCalls).toBe(4);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(["android", "ios-simulator"] as const)(
    "waitFor includeSnapshot returns the last completed %s frame on timeout, or null without one",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-timeout-"));
      const h = createMockHarness();
      h.trees = [buttonTree("@first1"), buttonTree("@final2"), buttonTree("@third3")];
      const provider = { ...h.provider, platform };
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({ platform, workspace_root: tmp, goal: "Check timeout frames" });
        const session = server.sessions.requireActive();
        const { runDir } = session;
        server.kernel.uiTreeMinIntervalMs = 60_000;
        const invoke = server.kernel.invoke.bind(server.kernel);
        let deadline = 0;
        vi.spyOn(server.kernel, "invoke").mockImplementation(async (method, args) => {
          const value = await invoke(method, args);
          if (method === "waitFor") {
            const step = args[0] as { kind: string; deadlineMs: number };
            if (step.kind === "start") deadline = step.deadlineMs;
            // Complete the second capture on time but deliver it after the worker deadline.
            if (step.kind === "poll" && value !== null) {
              await new Promise(resolve => setTimeout(resolve, deadline - Date.now() + 10));
            }
          }
          return value;
        });
        const result = await tools.get("tea_run_code")!({
          description: "Time out in transit, then during cooldown",
          code: `
            let calls = 0;
            const late = await tea.waitFor(s => {
              calls++;
              return s.byRef("@final2");
            }, { timeoutMs: 600, includeSnapshot: true, optional: true });
            if (calls !== 1 || late.node !== null || !late.snapshot.byRef("@final2")) throw Error("lost last frame");
            inspect(late.snapshot.savedPath);
            const empty = await tea.waitFor(() => { throw Error("unexpected frame"); },
              { timeoutMs: 500, includeSnapshot: true, optional: true });
            if (empty.node !== null || empty.snapshot !== null) throw Error("expected no frame");
            for (const opts of [{ optional: true }, { includeSnapshot: false, optional: true }, { includeSnapshot: undefined, optional: true }]) {
              const missed = await tea.waitFor(() => null, { timeoutMs: 500, ...opts });
              if (missed !== null) throw Error("changed optional timeout");
            }
          `,
        });
        expect(result.isError, textOf(result)).toBe(false);
        expect(h.treeCalls).toBe(2);
        // Allow one regular read. A null poll must not erase the previous snapshot.
        session.lastUiTreeFinishedAtMs = null;
        const missed = await tools.get("tea_run_code")!({
          description: "Keep the last frame after a null poll",
          code: `
            let seen;
            const miss = await tea.waitFor(s => { seen = s; }, { timeoutMs: 2000, includeSnapshot: true, optional: true });
            if (miss.node !== null || miss.snapshot.roots !== seen.roots ||
                !miss.snapshot.byRef("@third3") || "savedPath" in seen) throw Error("wrong last frame");
            inspect(miss.snapshot.savedPath);
          `,
        });
        expect(missed.isError, textOf(missed)).toBe(false);
        expect(h.treeCalls).toBe(3);
        const rows = fs.readFileSync(runDir.tracePath(), "utf8").trim().split("\n")
          .map(line => JSON.parse(line)).filter(row => row.op === "waitFor");
        expect(rows.map(row => row.result)).toEqual(
          [2, 0, 0, 0, 0, 1].map(polls => ({ polls, matched: false, timedOut: true })),
        );
        for (const row of rows.slice(1, 5)) expect(row).not.toHaveProperty("tree");
        expect(fs.readdirSync(runDir.treesPath())).toHaveLength(2);
        for (const [row, output, tree] of [[rows[0], result, h.trees[1]], [rows[5], missed, h.trees[2]]] as const) {
          expect(row.tree).toMatch(/^trees\//);
          expect(textOf(output)).toContain(`${runDir.relative}/${row.tree}`);
          expect(fs.readFileSync(path.join(runDir.absPath(), row.tree), "utf8")).toBe(tree);
        }
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(["android", "ios-simulator"] as const)("waitFor never backfills an absent final foreground on %s", async platform => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-missing-"));
    const h = createMockHarness();
    const tree = '[200x300]\nd0 @abc123 Button text="Ready" [0,0][50,40]';
    let calls = 0;
    const provider: DeviceProvider = {...h.provider, platform, async tree() {
      return ++calls === 1 ? {tree, page:"middle.app"} : {tree};
    }};
    const server = new TeaServer({sessions:new SessionManager(()=>provider)});
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({platform,workspace_root:tmp,goal:"Check missing foreground"});
      const session = server.sessions.requireActive();
      session.observePage("stale.app");
      h.currentPage = null;
      const poll = vi.spyOn(session, "pollDeviceEvents");
      const before = h.pageCalls;
      const key = platform==="android" ? "page" : "app";
      const result = await tools.get("tea_run_code")!({description:"Inspect final foreground", code:`
        const seen = [];
        await tea.waitFor(s=>{
          seen.push(s.${key});
          return seen.length===2 ? s.roots[0] : null;
        },{timeoutMs:2000});
        inspect(JSON.stringify(seen));
      `});
      const output = textOf(result);
      expect(result.isError, output).toBe(false);
      expect(output).toContain('["middle.app",null]');
      expect(output).not.toMatch(/stale\.app|app_changed|page_changed/);
      expect(output.match(/waitFor\s+matched/g)).toHaveLength(1);
      expect(poll.mock.calls.map(args=>args[0])).toEqual([null]);
      expect(session.currentPage).toBeNull();
      expect(session.observedPages.has("middle.app")).toBe(false);
      expect(h.pageCalls).toBe(before + (platform === "android" ? 2 : 0));
      const rows = fs.readFileSync(session.runDir.tracePath(),"utf8").trim().split("\n")
        .map(line=>JSON.parse(line)).filter(r=>r.op==="waitFor");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({[key]:null,result:{polls:2,matched:true,timedOut:false}});
    } finally {
      await server.dispose();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });

  it("waitFor reads Android trees and pages together, observing and saving only the last pair", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-activity-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Wait for Activity" });
      const session = server.sessions.requireActive();
      const observe = vi.spyOn(session, "observePage");
      const save = vi.spyOn(session.runDir, "saveTree");
      h.pageSequence = ["demo/.Loading", "demo/.Detail"];
      h.trees = [buttonTree("@first1"), buttonTree("@final2")];
      h.readOrder.length = 0;
      const tree = h.provider.tree;
      h.provider.tree = async (...args) => {
        const frame = await tree(...args);
        // Both calls must have started before the tree resolves, even on the first poll.
        expect(h.readOrder.slice(-2)).toEqual(["tree", "page"]);
        expect(observe).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        return frame;
      };
      const result = await tools.get("tea_run_code")!({
        description: "Select a node only on the destination page",
        code: `
          const pages = [];
          const { node, snapshot } = await tea.waitFor(s => {
            pages.push(s.page);
            return s.page === "demo/.Detail" ? s.roots[0] : null;
          }, { timeoutMs: 3000, includeSnapshot: true });
          inspect(JSON.stringify(pages), node.ref, snapshot.page, snapshot.savedPath);
        `,
      });
      const output = textOf(result);
      expect(result.isError, output).toBe(false);
      expect(output).toContain('["demo/.Loading","demo/.Detail"] @final2 demo/.Detail');
      expect(output).toContain(`${session.runDir.relative}/trees/0001-uitree.txt`);
      expect(output.match(/waitFor\s+matched/g)).toHaveLength(1);
      expect(h.readOrder).toEqual(["tree", "page", "tree", "page"]);
      expect(h.treeArgs).toEqual(Array(2).fill({ system: false, opts: undefined }));
      expect(observe.mock.calls).toEqual([["demo/.Detail"]]);
      expect(session.observedPages.has("demo/.Loading")).toBe(false);
      expect(session.observedPages.has("demo/.Detail")).toBe(true);
      expect(save.mock.calls).toEqual([[h.trees[1], "uitree"]]);
      const rows = fs.readFileSync(session.runDir.tracePath(), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.op === "waitFor");
      expect(rows).toEqual([expect.objectContaining({
        page: "demo/.Detail", tree: "trees/0001-uitree.txt", result: { matched: true, polls: 2, timedOut: false },
      })]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("waitForPage matches locally across polls, returns queryable snapshots and saves the last miss", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-page-snapshots-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Match pages" });
      const session = server.sessions.requireActive();
      server.kernel.uiTreeMinIntervalMs = 0;
      const ready = '[200x300 rotation=0]\nd0 @abc123 Button text="Ready" [0,0][50,40]';
      h.trees = [ready, ready, ready, ready, ready, ready, ready.replace("Ready", "Waiting")];
      h.pageSequence = [null, "demo/.Details", "demo/.Loading", "demo/.Details",
        "demo/.Loading", "demo/.Details", "demo/.Other"];
      const result = await tools.get("tea_run_code")!({
        description: "Match substrings and reusable global and sticky expressions",
        code: `
          const opts = { timeoutMs: 3000 };
          const global = /details$/ig, sticky = /demo.*Details$/y;
          for (const pattern of [global, sticky]) {
            pattern.lastIndex = 99;
            Object.freeze(pattern);
          }
          for (const pattern of ["Detail", global, sticky]) {
            const snap = await tea.waitForPage(pattern, opts);
            if (snap.page !== "demo/.Details" || !Object.isFrozen(snap) || snap.width !== 200 ||
                snap.find({ matchText: "Ready" }).ref !== "@abc123" || snap.filter(n => n.visible).length !== 1 ||
                snap.diff(snap.tree) !== "[diff unchanged]") throw Error("wrong snapshot");
            inspect(snap.savedPath);
          }
          if (global.lastIndex !== 99 || sticky.lastIndex !== 99) throw Error("modified caller regex");
        `,
      });
      const output = textOf(result);
      expect(result.isError, output).toBe(false);
      expect(output.match(/waitForPage\s+matched \(polls=2\)/g)).toHaveLength(3);
      expect(h.treeCalls).toBe(6);
      expect(session.observedPages.has("demo/.Loading")).toBe(false);
      server.kernel.uiTreeMinIntervalMs = 60_000;
      session.lastUiTreeFinishedAtMs = null;
      const timeout = await tools.get("tea_run_code")!({
        description: "Save the last completed miss, then time out before the next read",
        code: `
          inspect("miss", await tea.waitForPage("Details", { timeoutMs: 2000, optional: true }));
          inspect("empty", await tea.waitForPage(/Other/, { timeoutMs: 1, optional: true }));
        `,
      });
      expect(timeout.isError, textOf(timeout)).toBe(false);
      expect(textOf(timeout)).toContain("miss null");
      expect(textOf(timeout)).toContain("empty null");
      expect(textOf(timeout).match(/waitForPage\s+timed out/g)).toHaveLength(2);
      expect(session.treeReads.active).toBeNull();
      expect(session.currentPage).toBe("demo/.Other");
      expect(h.treeCalls).toBe(7);
      const rows = fs.readFileSync(session.runDir.tracePath(), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.op?.startsWith("waitFor"));
      expect(rows).toHaveLength(5);
      expect(rows.map(row => row.result.polls)).toEqual([2, 2, 2, 1, 0]);
      for (const [index, row] of rows.entries()) {
        expect(row).toMatchObject({
          type: "observe", op: "waitForPage", ok: true,
          page: index < 3 ? "demo/.Details" : index === 3 ? "demo/.Other" : null,
          result: { matched: index < 3, timedOut: index >= 3 },
        });
        if (index === 4) {
          expect(row).not.toHaveProperty("tree");
          continue;
        }
        expect(row.tree).toBe(`trees/000${index + 1}-uitree.txt`);
        if (index < 3) expect(output).toContain(`${session.runDir.relative}/${row.tree}`);
        expect(fs.readFileSync(path.join(session.runDir.absPath(), row.tree), "utf8"))
          .toBe(index < 3 ? ready : h.trees[6]);
      }
      expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(4);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("waitForPage rejects malformed matches and options before any RPC", async () => {
    const server = new TeaServer();
    const invoke = vi.spyOn(server.kernel, "invoke");
    try {
      const result = await createDirectToolHandlers(server).get("tea_run_code")!({
        description: "Validate waitForPage arguments locally",
        code: `
          const valid = { timeoutMs: 100 };
          const invalid = [
            [], ["page"], ["page", valid, undefined],
            ...["", "  ", null, undefined, 1, true, {}, [], () => true, { test: () => true },
                Object.create(RegExp.prototype),
                Object.create(RegExp.prototype, { source: { value: "x" }, flags: { value: "" } })].map(x => [x, valid]),
            ...[null, undefined, false, "100", {},
                ...[[], new Date(), new Map(), /x/].map(x => Object.assign(x, valid)),
                new (class { timeoutMs = 100 })(), Object.create(valid),
                { ...valid, includeSnapshot: false }, { ...valid, includeSnapshot: undefined },
                { ...valid, [Symbol()]: 1 }, Object.defineProperty({ ...valid }, "extra", { value: 1 }),
                ...[null, 1, "true", {}, []].map(optional => ({ ...valid, optional })),
                ...[0, -1, 600001, 1.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(timeoutMs => ({ timeoutMs })),
            ].map(x => [/page/, x]),
          ];
          for (const args of invalid) {
            try { await tea.waitForPage(...args); }
            catch (e) { if (e.code === "invalid_argument") continue; throw e; }
            throw Error("accepted invalid waitForPage arguments");
          }
        `,
      });
      expect(result.isError, textOf(result)).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await server.dispose();
    }
  });

  it("waitForPage shares the active wait slot with waitFor in either order", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-page-active-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Exclusive waits" });
      const session = server.sessions.requireActive();
      const result = await tools.get("tea_run_code")!({
        description: "Reject overlapping node and page waits",
        code: `
          const opts = { timeoutMs: 3000 };
          const page = () => tea.waitForPage("Main", opts);
          const node = () => tea.waitFor(s => s.roots[0], opts);
          for (const [start, conflict] of [[page, node], [node, page]]) {
            const pending = start();
            try { await conflict(); throw Error("accepted overlapping waits"); }
            catch (e) { if (e.code !== "invalid_argument") throw e; }
            if (!await pending) throw Error("lost the first wait");
          }
        `,
      });
      expect(result.isError, textOf(result)).toBe(false);
      expect(session.treeReads.active).toBeNull();
      expect(h.treeCalls).toBe(2);
      const rows = fs.readFileSync(session.runDir.tracePath(), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.op?.startsWith("waitFor"));
      expect(rows.map(row => row.op)).toEqual(["waitForPage", "waitFor"]);
      expect(rows.every(row => row.ok && row.result.matched)).toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(["ios-simulator", "ios-device"] as const)("rejects waitForPage before reading or reserving on %s", async platform => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-page-ios-"));
    const h = createMockHarness();
    const provider = { ...h.provider, platform };
    const server = new TeaServer({ sessions: new SessionManager(() => provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform, workspace_root: tmp, goal: "Check platform gate" });
      const session = server.sessions.requireActive();
      const pageCalls = h.pageCalls;
      const result = await tools.get("tea_run_code")!({
        description: "Reject an unsupported wait",
        code: 'await tea.waitForPage("Main", {timeoutMs: 600000})',
      });
      expect(result.isError).toBe(false);
      expect(textOf(result)).toMatch(/\[invalid_argument\] op=waitForPage .*only supported on Android/);
      expect(textOf(result)).toContain("tea.waitFor(select, opts)");
      expect(textOf(result)).toContain("tea.isAccessibilityReady()");
      expect(h.pageCalls).toBe(pageCalls);
      expect(h.treeCalls).toBe(0);
      expect(session.treeReads.active).toBeNull();
      expect(session.lastUiTreeFinishedAtMs).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("waitFor isolates concurrent callers and saves each final frame with its own foreground and path", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-summary-"));
    const h = createMockHarness();
    const first = '[200x300]\nd0 @abc123 Button text="Busy" [0,0][50,40]';
    const ready = first.replace("Busy","Ready").replace("200x300","300x600");
    const frames = [{tree:first,page:"hidden"}, {tree:ready,page:"new.app"}, {tree:ready}, {tree:ready,page:null},
      {tree:first,page:"explicit.app"}, {tree:first,page:"later.app"}, {tree:`${first}\n`, page:null}];
    const provider: DeviceProvider = {...h.provider, platform:"ios-simulator", async tree() {
      const frame = frames.shift();
      if (!frame) throw new Error("extra read");
      return frame;
    }};
    const server = new TeaServer({sessions:new SessionManager(()=>provider)});
    const tools = createDirectToolHandlers(server);
    const run = async (code:string) => {
      const result = await tools.get("tea_run_code")!({description:"Check waiting evidence", code});
      expect(result.isError,textOf(result)).not.toBe(true);
      return textOf(result);
    };
    try {
      await tools.get("preflight")!({platform:"ios-simulator",workspace_root:tmp,goal:"Check wait evidence"});
      const session = server.sessions.requireActive();
      const before = h.pageCalls;
      const firstRun = await run(`
        const picked = tea.waitFor(s => {
          if ("savedPath" in s || "page" in s) throw Error("unexpected metadata");
          return s.app==="new.app" ? s.roots[0] : null;
        }, {timeoutMs:3000});
        try { await tea.waitFor(()=>null,{timeoutMs:10}); throw Error("concurrent wait accepted"); }
        catch(e) { inspect(e.code,e.message); }
        inspect("picked",(await picked).text);
      `);
      expect(firstRun).toContain("invalid_argument");
      expect(firstRun).toContain("Combine conditions");
      expect(firstRun).toContain("picked Ready");
      expect(firstRun.indexOf("waitFor ")).toBeLessThan(firstRun.indexOf("invalid_argument"));
      expect(firstRun.match(/waitFor\s+matched/g)).toHaveLength(1);
      expect(session.geometry).toEqual({width:300,height:600});
      expect(session.currentPage).toBe("new.app");
      expect(session.observedPages.has("hidden")).toBe(false);
      const wait = 'await tea.click([1,2]); inspect((await tea.waitFor(s=>s.roots[0],{timeoutMs:1500})).ref)';
      await run(wait);
      expect(session.currentPage).toBeNull();
      await run(wait);
      expect(session.currentPage).toBeNull();
      const explicit = await run("await tea.click([1,2]); inspect((await tea.uiTree()).savedPath)");
      expect(explicit).toContain("trees/");
      await run(wait);
      await run(wait);
      expect(frames).toHaveLength(0);
      expect(h.pageCalls).toBe(before);
      const reads = fs.readFileSync(session.runDir.tracePath(),"utf8").trim().split("\n")
        .map(line=>JSON.parse(line)).filter(r=>r.op==="uiTree"||r.op==="waitFor");
      expect(reads.map(r=>r.app)).toEqual(["new.app",null,null,"explicit.app","later.app",null]);
      expect(reads.map(r=>r.result.polls)).toEqual([2,1,1,undefined,1,1]);
      expect(reads.map(r => r.tree)).toEqual(
        [1, 2, 3, 4, 5, 6].map(i => `trees/000${i}-uitree.txt`),
      );
      expect(reads.map(r => fs.readFileSync(path.join(session.runDir.absPath(), r.tree), "utf8")))
        .toEqual([ready, ready, ready, first, first, `${first}\n`]);
      expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(6);
    } finally {
      await server.dispose();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });

  it.each(["ok","fail"] as const)("waitFor stays throttled after an explicit %s read, even after an action",async mode=>{
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-regular-"));
    const h = createMockHarness();
    const server = new TeaServer({sessions:new SessionManager(()=>h.provider)});
    const tools=createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({platform:"android",workspace_root:tmp,goal:"Check explicit read pacing"});
      h.failNextTree = mode==="fail";
      const result = await tools.get("tea_run_code")!({description:"Check explicit read pacing",code:`
        await tea.click([1,2]);
        await tea.uiTree().catch(()=>null);
        inspect("short",await tea.waitFor(s=>s.roots[0],{timeoutMs:280,optional:true}));
      `});
      expect(textOf(result)).toContain("short null");
      expect(textOf(result)).not.toContain("was throttled");
      expect(h.treeCalls).toBe(1);
      expect(server.sessions.requireActive().lastUiTreeFinishedAtMs).not.toBeNull();
    } finally {await server.dispose();fs.rmSync(tmp,{recursive:true,force:true});}
  });

  it("waitFor flushes once when its worker exits between polls and the next run can wait", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-exit-"));
    const h = createMockHarness();
    const server = new TeaServer({sessions:new SessionManager(()=>h.provider)});
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({platform:"android",workspace_root:tmp,goal:"Check unexpected worker exit"});
      const session = server.sessions.requireActive();
      const pending = tools.get("tea_run_code")!({description:"Wait until the worker exits",code:
        'await tea.waitFor(()=>{while(true){}},{timeoutMs:10000})',timeout_ms:5000});
      await vi.waitFor(()=>expect(session.geometry).not.toBeNull(),{ timeout:3000, interval:10 });
      const worker = (server.repl as unknown as {worker:{child:import("node:child_process").ChildProcess}}).worker;
      expect(worker.child.kill("SIGKILL")).toBe(true);
      const killed = await pending;
      expect(killed.isError).toBe(true);
      expect(textOf(killed)).toContain("worker exited");
      expect(textOf(killed).match(/waitFor\s+error/g)).toHaveLength(1);
      expect(session.treeReads.active).toBeNull();
      const again = await tools.get("tea_run_code")!({description:"Wait after worker exit",code:
        'inspect((await tea.waitFor(s=>s.roots[0],{timeoutMs:2000})).tag)'});
      expect(again.isError,textOf(again)).toBe(false);
      const rows = fs.readFileSync(session.runDir.tracePath(),"utf8").trim().split("\n")
        .map(line=>JSON.parse(line)).filter(r=>r.op==="waitFor");
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ok:false,result:{polls:1,matched:false,timedOut:false}});
      expect(rows[1]).toMatchObject({ok:true,result:{polls:1,matched:true,timedOut:false}});
      expect(rows.map(r => r.tree)).toEqual(["trees/0001-uitree.txt", "trees/0002-uitree.txt"]);
      expect(rows[0].run_code_id).not.toBe(rows[1].run_code_id);
    } finally {
      await server.dispose();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  }, 10_000);

  it("waitFor keeps one trace on callback failure, worker timeout and unawaited completion", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-abort-"));
    const h = createMockHarness();
    const server = new TeaServer({sessions:new SessionManager(()=>h.provider)});
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({platform:"android",workspace_root:tmp,goal:"Check wait abort"});
      const session = server.sessions.requireActive();
      for (const [selector, timeout_ms, isToolError] of [
        ['throw Error("stop selector")', 3000, false],
        ["while(true) {}", 900, true],
      ] as const) {
        const res = await tools.get("tea_run_code")!({description:"Abort after receiving a sample",timeout_ms,
          code:`await tea.click([1,2]); await tea.waitFor(s=>{${selector}},{timeoutMs:5000})`});
        expect(res.isError).toBe(isToolError);
        expect(textOf(res)).toMatch(/^status: error /);
        expect(textOf(res).match(/waitFor\s+error/g)).toHaveLength(1);
        expect(session.treeReads.active).toBeNull();
      }
      const pending = await tools.get("tea_run_code")!({description:"Leave a pending wait behind",code:'void tea.waitFor(()=>null,{timeoutMs:5000})'});
      expect(textOf(pending).match(/waitFor\s+error/g)).toHaveLength(1);
      const rows = fs.readFileSync(session.runDir.tracePath(),"utf8").trim().split("\n")
        .map(line=>JSON.parse(line)).filter(r=>r.op==="waitFor");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ok:false,error_msg:"stop selector",result:{polls:1,matched:false,timedOut:false}});
      expect(rows[1]).toMatchObject({ok:false,error_code:"timeout",result:{polls:1,matched:false,timedOut:false}});
      expect(rows[0].tree).toBe("trees/0001-uitree.txt");
      expect(rows[1].tree).toBe("trees/0002-uitree.txt");
      expect(rows[2]).toMatchObject({ok:false,error_code:"cancelled"});
      expect(session.treeReads.active).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  }, 10_000);

  it("waitFor only re-arms after successful actions and serializes rounded element durations", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-actions-"));
    const h = createMockHarness();
    h.trees = ['[300x500]\nd0 @abc123 Button text="Ready" [0,0][80,50]'];
    const base = h.provider.perform.bind(h.provider);
    const provider: DeviceProvider = {...h.provider,async perform(c,op,body) {
      if (op==="click_element" && body.duration_ms===801) throw DeviceError.command("failed action");
      return base(c,op,body);
    }};
    const server = new TeaServer({sessions:new SessionManager(()=>provider)});
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({platform:"android",workspace_root:tmp,goal:"Check action pacing"});
      const result = await tools.get("tea_run_code")!({description:"Verify wait rearming",code:`
        const node = await tea.waitFor(s=>s.roots[0], {timeoutMs:1500});
        await tea.setClipboard("example");
        await node.click({durationMs:800.6}).catch(()=>null);
        inspect("without action",await tea.waitFor(s=>s.roots[0],{timeoutMs:180,optional:true}));
        await node.click({durationMs:800.4});
        await node.click({durationMs:40});
        inspect("after action", (await tea.waitFor(s=>s.roots[0],{timeoutMs:400})).ref);
        inspect("consumed", await tea.waitFor(s=>s.roots[0],{timeoutMs:180,optional:true}));
      `});
      const output = textOf(result);
      expect(result.isError,output).toBe(false);
      expect(output).toContain("without action null");
      expect(output).toContain("after action @abc123");
      expect(output).toContain("consumed null");
      expect(output).not.toContain("was throttled");
      expect(h.treeCalls).toBe(2);
      expect(h.performs.map(p=>[p.op,p.body.duration_ms])).toEqual([["click_element",800],["click_element",40]]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });

  it("waitFor rejects timers and keeps thrown getters in the read-only callback scope", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-readonly-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Check callback isolation" });
      const result = await tools.get("tea_run_code")!({
        description: "Exercise timer and error getter isolation",
        code: `
          let fired = false;
          const schedule = () => setTimeout(() => { fired = true; }, 0);
          try { await tea.waitFor(() => { schedule(); return null; }, { timeoutMs: 2500 }); }
          catch (e) { inspect("timer", e.message); }
          const attempted = [];
          const thrown = {
            get code() {
              try { tea.pressKey("home"); } catch (e) { attempted.push(e.message); }
              return "invalid_argument";
            },
            get message() {
              try { schedule(); } catch (e) { attempted.push(e.message); }
              throw Error("accessor failure");
            }
          };
          try { await tea.waitFor(() => { throw thrown; }, { timeoutMs: 2500 }); }
          catch (e) { inspect("original", e === thrown); }
          await tea.sleep(20);
          inspect("side effects", fired, JSON.stringify(attempted));
        `,
      });
      const output = textOf(result);
      expect(result.isError, output).toBe(false);
      expect(output).toContain("timer Tree callbacks cannot schedule timers.");
      expect(output).toContain("original true");
      expect(output).toContain('side effects false ["Tree callbacks must only query the snapshot.","Tree callbacks cannot schedule timers."]');
      expect(h.pressKeyCalls).toHaveLength(0);
      expect(h.performs).toHaveLength(0);
      expect(output.match(/waitFor\s+error \w+ \(polls=1\) \d+\.\ds/g)).toHaveLength(2);
      const session = server.sessions.requireActive();
      const rows = fs.readFileSync(session.runDir.tracePath(), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(r => r.op === "waitFor");
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ error_msg: "Tree callbacks cannot schedule timers.", duration_ms: expect.any(Number) });
      expect(rows[1]).toMatchObject({ error_code: "invalid_argument", error_msg: "waitFor selector failed", duration_ms: expect.any(Number) });
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates coordinate click duration before rounding and dispatches only valid screen clicks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-screen-duration-"));
    const h = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Check coordinate duration" });
      const result = await tools.get("tea_run_code")!({
        description: "Validate screen press boundaries before rounding",
        code: `
          for (const durationMs of [39.9, 10000.1, Number.MAX_VALUE, -Infinity, NaN, Infinity, null, "800", true, []]) {
            try { await tea.click([5, 9], { durationMs }); throw Error("invalid duration accepted"); }
            catch (e) { if (e.code !== "invalid_argument") throw e; }
          }
          await tea.click([5, 9]);
          for (const durationMs of [40, 40.5, 9999.5, 10000]) await tea.click([5, 9], { durationMs });
        `,
      });
      expect(result.isError, textOf(result)).toBe(false);
      expect(h.performs.map(({ op }) => op)).toEqual(Array(5).fill("click_screen"));
      expect(h.performs[0]!.body).not.toHaveProperty("duration_ms");
      expect(h.performs.slice(1).map(({ body }) => body.duration_ms)).toEqual([40, 41, 10000, 10000]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates element duration before rounding and never dispatches invalid clicks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-element-duration-"));
    const h = createMockHarness();
    h.trees = [buttonTree("@abc123")];
    const server = new TeaServer({ sessions: new SessionManager(() => h.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Check click duration" });
      const result = await tools.get("tea_run_code")!({ description: "Check element options before dispatch", code: `
        const target = await tea.waitFor(s => s.roots[0], { timeoutMs: 1500 });
        for (const durationMs of [39.9, 10000.1, Number.MAX_VALUE, -Infinity, NaN, Infinity, null, "800", true, []]) {
          try { await target.click({ durationMs }); throw Error("invalid duration accepted"); }
          catch (e) { if (e.code !== "invalid_argument") throw e; }
        }
        await target.click();
        await target.click({durationMs: 40});
        await target.click({durationMs: 799.5, offset: [1, -2]});
        await target.click({durationMs: 10000});
      ` });
      expect(result.isError, textOf(result)).toBe(false);
      expect(h.performs).toEqual([
        { op: "click_element", body: { ref: "@abc123", timeout_ms: 0 } },
        { op: "click_element", body: { ref: "@abc123", timeout_ms: 0, duration_ms: 40 } },
        { op: "click_element", body: { ref: "@abc123", timeout_ms: 0, duration_ms: 800, offset_x: 1, offset_y: -2 } },
        { op: "click_element", body: { ref: "@abc123", timeout_ms: 0, duration_ms: 10000 } },
      ]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects invalid within shapes with usable guidance and no device dispatch", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-gesture-shapes-"));
    const h = createMockHarness();
    const server = new TeaServer({sessions:new SessionManager(()=>h.provider)});
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({platform:"android",workspace_root:tmp,goal:"Check gesture validation"});
      const r = await tools.get("tea_run_code")!({description:"Reject unsupported regions", code:`
        for(const op of [tea.scroll, tea.swipe]) for(const within of [42,null,[],[1,2]]) {
          try { await op({direction:"up",within}); throw Error("accepted gesture"); }
          catch(e) { if (e.code!=="invalid_argument" || !/UiNode.*@ref.*Bounds.*rectangle/.test(e.message)) throw e; }
        }`});
      expect(r.isError,textOf(r)).not.toBe(true);
      expect(h.performs).toHaveLength(0);
      expect(h.displayMetricsCalls).toBe(0);
    } finally {
      await server.dispose();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });

  it.each(["android", "ios-simulator"] as const)("waitFor samples fresh %s trees locally and returns only a current node", async (platform) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-"));
    const h = createMockHarness();
    const provider: DeviceProvider = { ...h.provider, platform };
    const server = new TeaServer({ sessions: new SessionManager(() => provider) });
    const tools = createDirectToolHandlers(server);
    const run = (code: string) => tools.get("tea_run_code")!({ description: "Test fresh tree waits and errors", code });
    try {
      const pre = await tools.get("preflight")!({ platform, workspace_root: tmp, goal: "Wait for a new control" });
      expect(pre.isError).not.toBe(true);
      const { traceFile } = extractPreflightPaths(pre);
      const before = h.pageCalls;
      h.currentPage = null;
      h.trees = [
        '[500x900]\nd0 @abc123 Button text="Ready" [0,0][90,60]\nd0 @def456 Button text="Ready" [0,60][90,120]',
        '[500x900]\nd0 @def456 Button text="Ready" [0,60][90,120]',
      ];
      const found = await run(`
        const selected = await tea.waitFor(s => {
          if ((s.page ?? s.app) != null || "savedPath" in s) throw Error("Unexpected wait metadata");
          const hits = s.filter({ matchText:"^(?=Ready)Ready$", matchMode:"regex" });
          return hits.length === 1 ? hits[0] : null;
        }, {timeoutMs:2000});
        inspect(selected.ref, selected.bounds.center, (await tea.getCapabilities()).methods.includes("waitFor"));
      `);
      expect(textOf(found)).toContain("@def456");
      expect(textOf(found)).toContain("true");
      expect(textOf(found)).not.toContain("uiTree() was throttled");
      expect(h.treeCalls).toBe(2);
      expect(h.pageCalls).toBe(before + (platform === "android" ? 2 : 0));
      const session = server.sessions.requireActive();
      expect(session.geometry).toEqual({width:500,height:900});
      expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(1);
      const initialRows = fs.readFileSync(path.join(tmp, traceFile), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.op === "waitFor");
      expect(initialRows).toHaveLength(1);
      expect(initialRows[0]).toMatchObject({
        type:"observe", ok:true, result:{polls:2,matched:true,timedOut:false},
        tree:expect.stringMatching(/^trees\//),duration_ms:expect.any(Number),
      });
      expect(fs.readFileSync(path.join(session.runDir.absPath(), initialRows[0].tree), "utf8")).toBe(h.trees[1]);
      expect(textOf(found).match(/waitFor\s+matched/g)).toHaveLength(1);
      const repeated = await run("inspect(await tea.waitFor(s=>s.roots[0],{timeoutMs:50,optional:true}))");
      expect(textOf(repeated)).toContain("timed out");
      expect(textOf(repeated)).not.toContain("was throttled");
      expect(h.treeCalls).toBe(2);
      expect(h.performs).toHaveLength(0);
      const click = await run("await selected.click()");
      expect(click.isError).not.toBe(true);
      expect(h.performs[0]?.body).toMatchObject({ ref: "@def456" });

      const rejected = await run(`
        for(const fn of [
          () => tea.waitFor({}, {timeoutMs:500}),
          () => tea.waitFor(s=>null,{timeoutMs:0}),
          () => tea.waitFor(s=>null,{timeoutMs:100,poll:10}),
          () => tea.waitFor(s=>selected,{timeoutMs:1000}),
          () => tea.waitFor(()=>true,{timeoutMs:1000}),
          () => tea.waitFor(s=>s.some({matchText:"Ready"}),{timeoutMs:1000}),
          () => tea.waitFor(async s=>s.roots[0],{timeoutMs:1000}),
          () => tea.waitFor(async s=>{const hit=await s.roots[0];await hit.click();return hit},{timeoutMs:1000}),
          () => tea.waitFor(s=>s.find(async n=>n.text==="Ready"),{timeoutMs:1000}),
          () => tea.waitFor(s=>s.find(()=>({then(){}})),{timeoutMs:1000}),
          () => selected.closest(async () => false),
          () => selected.filter(async n => {await Promise.resolve();await n.click();return false}),
          () => tea.waitFor(s=>tea.uiTree(),{timeoutMs:1000}),
          () => tea.waitFor(s=>{throw new Error("selector-error")},{timeoutMs:1000})
        ]) {
          try { await fn();inspect("unexpected success"); } catch(e) { inspect(e.message); }
        }
      `);
      expect(textOf(rejected)).toContain("Tree predicates must be synchronous");
      expect(textOf(rejected)).toContain("selector-error");
      expect(textOf(rejected)).toContain("must only query");
      expect(textOf(rejected)).toContain("current snapshot");
      expect(textOf(rejected)).not.toContain("unexpected success");
      expect(h.performs).toHaveLength(1);
      h.failNextTree = true;
      expect(textOf(await run("await tea.waitFor(s=>s.roots[0], {timeoutMs:1000})"))).toContain("mock tree failure");
      h.treeDelayMs = 180;
      const late = await run("inspect('timeout', await tea.waitFor(s=>s.roots[0], {timeoutMs:40,optional:true}))");
      expect(textOf(late)).toContain("timeout null");
      h.treeDelayMs = 0;
      const absent = await run("inspect('absent', await tea.waitFor(s=>s.find({matchText:'missing'}), {timeoutMs:150,optional:true}))");
      expect(textOf(absent)).toContain("absent null");
      expect(h.performs).toHaveLength(1);
      await tools.get("landing")!({ reason: "completed", note: "Verified wait behavior" });
      const trace = fs.readFileSync(path.join(tmp, traceFile), "utf8").trim().split("\n").map(line=>JSON.parse(line));
      const samples = trace.filter(e=>e.op==="waitFor");
      expect(samples[1]).toMatchObject({ok:true,result:{polls:0,matched:false,timedOut:true}});
      expect(samples[1]).not.toHaveProperty("tree");
      expect(samples.filter(e=>e.error_msg==="selector-error")).toHaveLength(1);
      expect(samples.some(e=>e.tree && e.type==="observe")).toBe(true);
      expect(samples.every(e=>e[platform==="android"?"page":"app"]===null)).toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("supports event-driven tea.waitTransient branching, portable regex translation and separate node timeouts", async () => {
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
      expect(apiRefText).toContain("original target only, 0..500, default 0");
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
      expect(refTool?.description).toContain("runtime API reference");

      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify tea.waitTransient matched/timedOut branching and validation",
        workspace_root: tmp,
      });
      expect(pre.isError).not.toBe(true);
      const { traceFile } = extractPreflightPaths(pre);

      // Android launches the independent reads together.
      harness.readOrder.length = 0;
      const orderRes = await tools.get("tea_run_code")!({
        description: "Verify uiTree starts both Android reads",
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
      expect(out).toMatch(/waitTransient\s+matched toast "已保存 3 条" {2}\d+\.\ds/);
      expect(out).toMatch(/waitTransient\s+timed out {2}\d+\.\ds/);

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
          await t2.byRef("@welc01").click();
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
      expect(fullText).toMatch(
        /uiTree\(\) was throttled \(minimum interval 500ms, waited \d+ms\)\. Reuse existing snapshots—including waitFor\(\.\.\., \{ includeSnapshot: true \}\)\.snapshot—instead of calling uiTree\(\) right after waitFor\(\); use tea\.waitFor\(\) for delayed UI targets\./,
      );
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
          await tea.click([100, 150]);
          const targetNode = (await tea.uiTree()).find(n => n.ref);
          await targetNode.typeText("hi");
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
      expect(actOut).toMatch(/>>> typeText\("@[0-9a-z]{6,8}", "hi"\)/);
      expect(actOut).toContain('>>> setClipboard("clip")  ok');
      expect(actOut).toContain(">>> swipe(up");
      expect(actOut).toContain(">>> pressKey(back)  ok");
      expect(actOut).toContain(">>> closeApp(com.demo)  ok");
      expect(actOut).toContain("anr                   ");
      expect(actOut).toContain("<system-reminder>");
      expect(actOut).toContain("ANR detected during run:");
      expect(actOut.split("<system-reminder>")[1]).toContain("Never silently restart the app to hide it.");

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
      expect(wdOut.split("<system-reminder>")[1]).toContain("Never silently restart the app to hide it.");
      expect(wdOut).not.toContain("ANR detected during run:");

      // 2. All 5 observation method error lines in timeline + excluded listApps error omits timeline
      harness.failNextTree = true;
      harness.failNextShot = true;
      harness.failNextWaitTransient = true;
      harness.findResults = ["__ERR__:missing target"];
      harness.findIdx = 0;
      const obsErrRes = await tools.get("tea_run_code")!({
        description: "Collect error timeline rows for observation methods",
        code: `
          const shotOk = await tea.screenshot().catch(() => null);
          await tea.uiTree().catch(() => null);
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
      expect(obsErrText).toContain("waitTransient         error command_failed");
      expect(obsErrText).toContain("fastFindByImage       error vision_not_configured");

      // 2b. swipe({ within }) still throws element_not_found when internal resolve_target finds no match.
      harness.findResults = [""];
      harness.findIdx = 0;
      const zeroFindRes = await tools.get("tea_run_code")!({
        description: "Verify swipe within still errors when resolve_target finds nothing",
        code: `
          let swipeErrCode = null;
          try {
            await tea.swipe({ direction: "up", within: "@miss01" });
          } catch (err) {
            swipeErrCode = (err && typeof err === "object" && "code" in err) ? err.code : String(err);
          }
          inspect(JSON.stringify({ swipeErrCode }));
        `,
      });
      expect(zeroFindRes.isError, textOf(zeroFindRes)).toBe(false);
      expect(textOf(zeroFindRes)).toContain('"swipeErrCode":"element_not_found"');

      const excludedErrRes = await tools.get("tea_run_code")!({
        description: "Failing excluded listApps omits timeline",
        code: `await tea.listApps({ badKey: 1 } as never);`,
      });
      expect(excludedErrRes.isError).toBe(false);
      const excludedErrText = textOf(excludedErrRes);
      expect(excludedErrText).toMatch(/^status: error \(\d+\.\ds\)\nerror: /);
      expect(excludedErrText).not.toContain("timeline:");

      // 3. JS error name preservation (ReferenceError, empty TypeError) + transpile error format
      const refErrRes = await tools.get("tea_run_code")!({
        description: "ReferenceError preserves error name",
        code: `inspect((undeclaredVarForTest as unknown));`,
      });
      expect(refErrRes.isError).toBe(false);
      expect(textOf(refErrRes)).toMatch(/^status: error \(\d+\.\ds\)\nerror: ReferenceError:/);

      const emptyTypeErrRes = await tools.get("tea_run_code")!({
        description: "Empty-message TypeError preserves TypeError name",
        code: `throw new TypeError();`,
      });
      expect(emptyTypeErrRes.isError).toBe(false);
      expect(textOf(emptyTypeErrRes)).toMatch(/^status: error \(\d+\.\ds\)\nerror: TypeError$/);

      const transpileErrRes = await tools.get("tea_run_code")!({
        description: "Transpile error follows unified status/error format",
        code: `return 123;`,
      });
      expect(transpileErrRes.isError).toBe(false);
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

      // 5b. UI-mutating actions reset the 500ms uiTree throttle, setClipboard does NOT, and 3 back-to-back uiTree() calls still throttle twice
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const actionResetStart = Date.now();
      const actionResetRes = await tools.get("tea_run_code")!({
        description: "Verify UI-mutating action resets uiTree throttle",
        code: `
          await s.byRef("@welc01").click();
          await tea.uiTree();
        `,
      });
      expect(actionResetRes.isError, textOf(actionResetRes)).toBe(false);
      expect(Date.now() - actionResetStart).toBeLessThan(400);
      const actionResetText = textOf(actionResetRes);
      expect(actionResetText).not.toContain("uiTree throttle");
      expect(actionResetText).not.toContain("minimum interval 500ms");

      // setClipboard does NOT reset the 500ms throttle timer
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const clipThrottleStart = Date.now();
      const clipThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify setClipboard does not reset uiTree throttle",
        code: `
          await tea.setClipboard("keep-throttle");
          await tea.uiTree();
        `,
      });
      expect(clipThrottleRes.isError, textOf(clipThrottleRes)).toBe(false);
      expect(Date.now() - clipThrottleStart).toBeGreaterThanOrEqual(350);
      expect(textOf(clipThrottleRes)).toMatch(/delayed \d+\.\ds by uiTree throttle/);

      // Failed UI-mutating action does NOT reset the 500ms throttle timer
      const origPerform5b = harness.provider.perform.bind(harness.provider);
      let failOneClick = true;
      harness.provider.perform = async (c, op, body) => {
        if (op === "click_element" && failOneClick) {
          failOneClick = false;
          throw DeviceError.failure("element_not_found", "missing");
        }
        return origPerform5b(c, op, body);
      };
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const failedActionThrottleStart = Date.now();
      const failedActionThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify failed UI-mutating action does not reset uiTree throttle",
        code: `
          try { await s.byRef("@welc01").click(); } catch {}
          await tea.uiTree();
        `,
      });
      harness.provider.perform = origPerform5b;
      expect(failedActionThrottleRes.isError, textOf(failedActionThrottleRes)).toBe(false);
      expect(Date.now() - failedActionThrottleStart).toBeGreaterThanOrEqual(350);
      expect(textOf(failedActionThrottleRes)).toMatch(/delayed \d+\.\ds by uiTree throttle/);

      // 3 back-to-back read-only uiTree() calls throttle twice and summarize cleanly
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      const multiThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify consecutive read-only uiTree calls throttle twice and summarize in reminder",
        code: `
          await tea.uiTree();
          await tea.uiTree();
          await tea.uiTree();
        `,
      });
      expect(multiThrottleRes.isError, textOf(multiThrottleRes)).toBe(false);
      const multiThrottleText = textOf(multiThrottleRes);
      expect(multiThrottleText).toMatch(
        /uiTree\(\) was throttled 2 times \(minimum interval 500ms, waited \d+\.\ds total\)\. Reuse existing snapshots—including waitFor\(\.\.\., \{ includeSnapshot: true \}\)\.snapshot—instead of calling uiTree\(\) right after waitFor\(\); use tea\.waitFor\(\) for delayed UI targets\./,
      );

      // 6. Idle worker unexpected exit between runs triggers REPL-cleared <system-reminder> on next run
      const childProc = (
        server.repl as unknown as { worker: { child: { kill: (sig: string) => void } | null } }
      ).worker.child;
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
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      harness.hangNextClick = true;
      const hungClickRes = await tools.get("tea_run_code")!({
        description: "Timeout while click is in flight",
        timeout_ms: 250,
        code: `await (await tea.uiTree()).byRef("@welc01").click();`,
      });
      expect(hungClickRes.isError).toBe(true);
      const hungClickText = textOf(hungClickRes);
      expect(hungClickText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(hungClickText).toContain("timeline:");
      expect(hungClickText).toContain('>>> click("@welc01")  error timeout');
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

  it.each(["ios-simulator", "ios-device"] as const)(
    "rejects every second openApp and typeText argument before dispatch on %s",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-arity-"));
      const h = createMockHarness();
      const provider: DeviceProvider = {
        ...h.provider,
        platform,
        capabilities: () => ({
          ...h.provider.capabilities(), platform, supportsAppEntry: false, supportsInputAppend: false,
        }),
      };
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      try {
        await server.sessions.start({ platform, goal: "Check argument counts", workspace_root: tmp });
        const result = await createDirectToolHandlers(server).get("tea_run_code")!({
          description: "Check iOS argument counts through the worker",
          code: `
            for (const extra of [{}, undefined, null, { entry: undefined }, { append: false }]) {
              for (const call of [() => tea.openApp("demo.invalid", extra), () => tea.typeText("bad", extra)]) {
                try { await call() }
                catch (err) { if (err.code === "invalid_argument") continue; throw err }
                throw Error("Accepted an extra argument")
              }
            }
            await tea.openApp("demo.valid")
            await tea.typeText("ok")
          `,
        });
        expect(result.isError, textOf(result)).toBe(false);
        expect(h.launches).toEqual([{ pkg: "demo.valid" }]);
        expect(h.performs.filter(p => p.op === "type_text")).toEqual([
          { op: "type_text", body: { text: "ok" } },
        ]);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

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
      supportsElementRef: true,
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
        description: "Check offline getCapabilities defaults and uiTree envelope",
        code: `
          const offCaps = await tea.getCapabilities();
          let offUiTreeMsg = "";
          try { await tea.uiTree(); } catch (e) { offUiTreeMsg = String((e as Error).message ?? e); }
          inspect({ offCaps, hasPage: "currentPage" in offCaps, hasApp: "currentApp" in offCaps, offUiTreeMsg });
        `,
      });
      expect(offlineRes.isError).toBe(false);
      const offlineText = textOf(offlineRes);
      expect(offlineText).toContain("platform: null");
      expect(offlineText).toContain("activeSession: false");
      expect(offlineText).toContain("hasPage: false");
      expect(offlineText).toContain("hasApp: false");
      expect(offlineText).toContain("[session_missing] op=uiTree");
      expect(offlineText).toContain("next:");
      expect(offlineText).toContain("supportedKeys: []");
      expect(offlineText).toContain("supportsAppEntry: false");
      expect(offlineText).toContain("supportsInputAppend: false");
      expect(offlineText).toContain("supportsElementRef: false");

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
        description: "Verify Android capabilities, component refs, listApps, waitTransient notification, and warning",
        code: `
          const caps = await tea.getCapabilities();
          const apps = await tea.listApps();
          const openRes = await tea.openApp("com.demo", { entry: ".MainActivity" });
          const clickRes = await (await tea.uiTree()).byRef("@welc01").click();
          const swipeRes = await tea.swipe({ direction: "up" });
          const closeRes = await tea.closeApp("com.demo");
          const notif = await tea.waitTransient({ matchText: "验证码" });
          inspect({ caps, apps: apps.apps, openRes, clickRes, swipeRes, closeRes, notif });
        `,
      });
      expect(androidRes.isError, textOf(androidRes)).toBe(false);
      const androidText = textOf(androidRes);
      expect(androidText).toContain("platform: 'android'");
      expect(androidText).not.toMatch(/\bcurrent(?:Page|App)\b/);
      expect(androidText).toContain("supportsAppEntry: true");
      expect(androidText).toContain("supportsInputAppend: true");
      expect(androidText).toContain("supportsElementRef: true");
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
      expect(clickCall?.body).toEqual({ ref: "@welc01", timeout_ms: 0 });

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
          const iosNode = (await tea.uiTree()).find(n => n.ref);
          await capture("node_typeText_ios", () => iosNode.typeText("hi"));
          await capture("openApp_entry_str", () => tea.openApp("com.apple.Preferences", { entry: "Main" }));
          await capture("openApp_entry_obj", () => (tea.openApp as any)({ appId: "com.apple.Preferences", entry: "Main" }));
          await capture("typeText_append_true", () => tea.typeText("hi", { append: true }));
          await capture("typeText_append_false", () => tea.typeText("hi", { append: false }));
          await capture("typeText_obj_legacy", () => (tea.typeText as any)({ text: "hi" }));
          await capture("typeText_empty_str", () => tea.typeText(""));
          await capture("typeText_selector_key", () => (tea.typeText as any)({ text: "hi", matchId: "f" }));
          await capture("pressKey_back", () => tea.pressKey("back"));
          await capture("pressKey_recents", () => tea.pressKey("recents"));
          await capture("pressKey_notifications", () => tea.pressKey("notifications"));
          const okOpen = await tea.openApp("com.apple.Preferences");
          const okTypeStr = await tea.typeText("hi");
          const okKey = await tea.pressKey("home");
          inspect({
            caps,
            gateErrors,
            emptyHintOk:
              (gateMsgs.typeText_empty_str ?? "").includes("non-empty string") &&
              (gateMsgs.typeText_empty_str ?? "").includes("backspace"),
            hasLegacyInputText: "inputText" in tea,
            okOpen,
            okTypeStr,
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
      expect(iosText).toContain("supportsElementRef: true");
      expect(iosText).toContain("node_typeText_ios: 'invalid_argument'");
      expect(iosText).toContain("openApp_entry_str: 'invalid_argument'");
      expect(iosText).toContain("openApp_entry_obj: 'invalid_argument'");
      expect(iosText).toContain("typeText_append_true: 'invalid_argument'");
      expect(iosText).toContain("typeText_append_false: 'invalid_argument'");
      expect(iosText).toContain("typeText_obj_legacy: 'invalid_argument'");
      expect(iosText).toContain("typeText_empty_str: 'invalid_argument'");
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
          let rpcIsError = false;
          let rpcCode = "";
          try {
            await tea.pressKey("not_a_real_key" as never);
          } catch (e) {
            rpcIsError = e instanceof Error;
            rpcCode = (e as Error & { code?: string }).code ?? "";
          }
          inspect(JSON.stringify({
            rootsIsArray: snap.roots instanceof Array,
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
      expect(nullProtoThrow.isError).toBe(false);
      expect(textOf(nullProtoThrow)).not.toContain("REPL worker exited");

      const symThrow = await tools.get("tea_run_code")!({
        description: "Throw Symbol without crashing worker",
        code: `throw Symbol("boom");`,
      });
      expect(symThrow.isError).toBe(false);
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
        code: `await tea.swipe({ direction: "up", within: "@miss01" });`,
      });
      expect(swipeWithinMissing.isError).toBe(false);
      const withinErrText = textOf(swipeWithinMissing);
      expect(withinErrText).toContain("[element_not_found] op=swipe");
      expect(withinErrText).toContain("next:");
      expect(withinErrText).not.toContain("fastFindByImage");

      // Fresh session with unavailable displayMetrics -> swipe prep throws display_metrics_unavailable with ZERO provider.tree() calls
      harness.displayMetrics = null;
      harness.treeCalls = 0;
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
      expect(harness.treeCalls).toBe(0);

      // Mode 2 percent drag also wraps display_metrics_unavailable via errorDetail without calling provider.tree()
      const dragNoMetrics = await tools.get("tea_run_code")!({
        description: "Verify drag percent prep display_metrics_unavailable wraps errorDetail",
        code: `await tea.swipe({ from: [50, 80], to: [50, 20], unit: "percent" });`,
      });
      expect(dragNoMetrics.isError).toBe(true);
      expect(textOf(dragNoMetrics)).toContain("[display_metrics_unavailable] op=swipe");
      expect(textOf(dragNoMetrics)).toContain("next:");
      expect(harness.treeCalls).toBe(0);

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
    "returns app on %s uiTree/getCapabilities, omits app/page on screenshot without calling page(), hydrates uiTree in iOS mode, and emits app_changed",
    async (iosVariant) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-app-semantics-"));
    let activeBundle = "com.apple.Preferences";
    let pageCalls = 0;
    const pendingSignalEvents: Array<{ epochMs: number; kind: "notification"; pkg: string | null; component: null; pid: null; detail: string }> = [];
    let signalClockBiasMs = 0;
    const iosMock: DeviceProvider = {
      platform: iosVariant,
      capabilities: () => ({
        platform: iosVariant,
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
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
        pageCalls += 1;
        return activeBundle;
      },
      async tree(): Promise<{ tree: string }> {
        return {
          tree: `[1179x2556 rotation=0]\n- Application app-id="${activeBundle}" [0,0][1179,2556]\n  - Button text="General" [60,300][1119,420]`,
        };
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
        if (op === "resolve_target") {
          return JSON.stringify({
            ok: true,
            bounds: { left: 60, top: 300, right: 1119, bottom: 420 },
            detail: "resolved General",
          });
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
        description: "Verify iOS return shapes, hydrated uiTree omits Android flags, and app_changed emits on app switch",
        code: `
          const caps = await tea.getCapabilities();
          const snap = await tea.uiTree();
          const btn = snap.find((n) => n.text === "General");
          const shot = await tea.screenshot();
          await tea.openApp("com.apple.mobilesafari");
          const afterSnap = await tea.uiTree();
          inspect({
            capsHasApp: "currentApp" in caps,
            capsHasPage: "currentPage" in caps,
            snapApp: snap.app,
            snapHasPage: "page" in snap,
            shotHasApp: "app" in shot,
            shotHasPage: "page" in shot,
            shotKeys: Object.keys(shot).sort(),
            afterApp: afterSnap.app,
            btnHasClickable: btn ? ("clickable" in btn) : null,
          });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);
      expect(out1).toContain("capsHasApp: false");
      expect(out1).toContain("capsHasPage: false");
      expect(out1).toContain("snapApp: 'com.apple.Preferences'");
      expect(out1).toContain("snapHasPage: false");
      expect(out1).toContain("shotHasApp: false");
      expect(out1).toContain("shotHasPage: false");
      expect(out1).toContain("[ 'format', 'height', 'savedPath', 'width' ]");
      expect(out1).toContain("afterApp: 'com.apple.mobilesafari'");
      expect(out1).toContain("btnHasClickable: false");
      expect(out1).toContain("app_changed           com.apple.Preferences -> com.apple.mobilesafari");
      expect(out1).not.toContain("page_changed");
      // preflight refreshPage (1) + 2 uiTree calls (plain string fallback = 2) = 3; screenshot() did NOT call page()
      expect(pageCalls).toBe(3);

      // The trace retains the session's last observed app without a new page query.
      const pageCallsBeforeShot = pageCalls;
      const shotOnlyRun = await tools.get("tea_run_code")!({
        description: "Verify screenshot() makes zero provider.page() calls",
        code: `
          const s2 = await tea.screenshot();
          inspect({ hasApp: "app" in s2, hasPage: "page" in s2, w: s2.width, h: s2.height });
        `,
      });
      expect(shotOnlyRun.isError, textOf(shotOnlyRun)).toBe(false);
      expect(pageCalls).toBe(pageCallsBeforeShot);
      expect(textOf(shotOnlyRun)).toContain("hasApp: false, hasPage: false, w: 1179, h: 2556");
      const traceAfterShot = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const shotTraceRows = traceAfterShot.filter((r) => r.op === "screenshot");
      expect(shotTraceRows.at(-1)?.app).toBe("com.apple.mobilesafari");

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

      // Landing reports the device and evidence without prescribing a report format.
      const landRes = await tools.get("landing")!({ reason: "completed", note: "done" });
      expect(landRes.isError).not.toBe(true);
      expect(textOf(landRes)).toContain("device: IOS-SIM-1");
      expect(textOf(landRes)).toContain("Evidence preserved in runs/");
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
        supportsElementRef: true,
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
    "enforces stateless iOS-only isAccessibilityReady(appIdOrOpts?), zero target_app smuggling, foreground app_not_ready propagation, and zero uiTree throttle interference (%s)",
    async (iosVariant) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-readiness-"));
      let activeBundle = "com.apple.springboard";
      let appReady = false;
      const readinessCalls: Array<string | null | undefined> = [];
      let treeCallCount = 0;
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
              supportsElementRef: false,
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
              return { tree: '[1080x2400 rotation=0]\n- TextView text="Home" [0,0][100,100]' };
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
            supportsElementRef: true,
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
            if (!appReady) {
              return {
                ready: false,
                app: null,
                detail: `Waiting for ${targetAppId ?? activeBundle} accessibility server.`,
              };
            }
            const resolvedApp = targetAppId ?? activeBundle;
            activeBundle = resolvedApp;
            return { ready: true, app: resolvedApp };
          },
          async tree() {
            treeCallCount += 1;
            if (!appReady) {
              throw DeviceError.failure(
                "app_not_ready",
                `Foreground app ${activeBundle} is still starting.`,
              );
            }
            return {
              tree: `[1179x2556 rotation=0]\n- Application app-id="${activeBundle}" [0,0][1179,2556]\n  - @7k2mpq Button id="list" text="Ready" [40,200][1100,1200]`,
              page: activeBundle,
            };
          },
          async shot() {
            return { bytes: await makePngBytes(60), meta: { width: 1179, height: 2556, format: "png" } };
          },
          async apps() {
            return [];
          },
          async launch(_c, appId) {
            activeBundle = appId;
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
            if (
              !appReady &&
              (op === "resolve_target" || op === "click_element")
            ) {
              throw DeviceError.failure(
                "app_not_ready",
                `Foreground app ${activeBundle} is still starting.`,
              );
            }
            if (op === "resolve_target") {
              return JSON.stringify({
                ok: true,
                bounds: { left: 40, top: 200, right: 1100, bottom: 1200 },
                detail: "resolved target",
              });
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
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), hasPage: caps.methods.includes("waitForPage"), errCode });
          `,
        });
        expect(offlineRes.isError, textOf(offlineRes)).toBe(false);
        expect(textOf(offlineRes)).toContain("hasMethod: false");
        expect(textOf(offlineRes)).toContain("hasPage: false");
        expect(textOf(offlineRes)).toContain("errCode: 'session_missing'");

        // 2. Android: getCapabilities omits isAccessibilityReady; calling it throws invalid_argument
        await tools.get("preflight")!({
          platform: "android",
          goal: "Verify Android omits isAccessibilityReady",
          workspace_root: tmp,
        });
        const androidRes = await tools.get("tea_run_code")!({
          description: "Verify Android rejection and no pendingLaunchAppId on Session",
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
            await tea.swipe({ direction: "up", within: "@home01" }).catch(() => null);
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"),
              hasPage: caps.methods[caps.methods.indexOf("waitFor") + 1] === "waitForPage", errCode, errMsg });
          `,
        });
        expect(androidRes.isError, textOf(androidRes)).toBe(false);
        expect(textOf(androidRes)).toContain("hasMethod: false");
        expect(textOf(androidRes)).toContain("hasPage: true");
        expect(textOf(androidRes)).toContain("errCode: 'invalid_argument'");
        expect(textOf(androidRes)).toContain("is only supported on iOS platforms");
        expect("pendingLaunchAppId" in server.sessions.getActive()!).toBe(false);
        expect(performCalls.find((p) => p.op === "resolve_target")?.body.target_app).toBeUndefined();
        performCalls.length = 0;

        // 3. iOS: capabilities include isAccessibilityReady, strict optional appId validation, zero target_app smuggling
        const iosPre = await tools.get("preflight")!({
          platform: iosVariant,
          goal: "Verify stateless iOS readiness and optional appId validation",
          workspace_root: tmp,
        });
        expect(iosPre.isError).toBeFalsy();
        expect("pendingLaunchAppId" in server.sessions.getActive()!).toBe(false);
        const { traceFile } = extractPreflightPaths(iosPre);

        const validationRun = await tools.get("tea_run_code")!({
          description: "Verify isAccessibilityReady optional appId forms and invalid argument rejections",
          code: `
            const caps = await tea.getCapabilities();
            const argErrors: Record<string, string> = {};
            const cap = async (k: string, fn: () => Promise<unknown>) => {
              try { await fn(); argErrors[k] = "OK"; } catch (e) { argErrors[k] = (e as { code?: string }).code ?? "ERR"; }
            };
            await cap("emptyStr", () => tea.isAccessibilityReady(""));
            await cap("blankStr", () => tea.isAccessibilityReady("   "));
            await cap("spaceStr", () => tea.isAccessibilityReady("com.example App"));
            await cap("emptyObj", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)({}));
            await cap("objApp", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)({ appId: "com.example.ObjApp" }));
            await cap("unknownKey", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)({ target_app: "com.a" }));
            await cap("nullArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(null));
            await cap("numArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(42));
            await cap("boolArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(true));
            await cap("arrArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(["com.a"]));
            await cap("extraArg", () => (tea.isAccessibilityReady as (...a: unknown[]) => Promise<unknown>)(undefined, "x"));
            await cap("twoArgs", () => (tea.isAccessibilityReady as (...a: unknown[]) => Promise<unknown>)("com.a", "com.b"));

            const okZero = await tea.isAccessibilityReady();
            const okUndef = await (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(undefined);
            const okStr = await tea.isAccessibilityReady("  com.example.StrApp  ");
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), hasPage: caps.methods.includes("waitForPage"), argErrors, okZero, okUndef, okStr });
          `,
        });
        expect(validationRun.isError, textOf(validationRun)).toBe(false);
        const valOut = textOf(validationRun);
        expect(valOut).toContain("hasMethod: true");
        expect(valOut).toContain("hasPage: false");
        for (const key of [
          "emptyStr",
          "blankStr",
          "spaceStr",
          "emptyObj",
          "objApp",
          "unknownKey",
          "nullArg",
          "numArg",
          "boolArg",
          "arrArg",
          "extraArg",
          "twoArgs",
        ]) {
          expect(valOut).toContain(`${key}: 'invalid_argument'`);
        }
        expect(readinessCalls).toEqual([
          null,
          null,
          "com.example.StrApp",
        ]);

        appReady = true;
        const warm = await tools.get("tea_run_code")!({
          description: "Select a live node before the cold launch",
          code: 'const warmNode = (await tea.uiTree()).byRef("@7k2mpq"); inspect(warmNode.ref);',
        });
        expect(warm.isError, textOf(warm)).toBe(false);

        // Cold launch: unready foreground fails fast with app_not_ready; zero target_app sent anywhere
        readinessCalls.length = 0;
        treeCallCount = 0;
        performCalls.length = 0;
        appReady = false;
        const coldStartBefore = Date.now();
        const coldRun = await tools.get("tea_run_code")!({
          description: "Verify cold-launch app_not_ready without target_app smuggling while screenshot/coords remain usable",
          code: `
            await tea.openApp("com.example.ColdApp");
            const r1 = await tea.isAccessibilityReady("com.example.ColdApp");
            const r2 = await tea.isAccessibilityReady("com.example.ColdApp");

            const notReadyCodes: Record<string, string> = {};
            const checkNotReady = async (name: string, fn: () => Promise<unknown>) => {
              try { await fn(); notReadyCodes[name] = "DID_NOT_THROW"; } catch (e) {
                const err = e as Error & { code?: string };
                notReadyCodes[name] = (err.code ?? "") + ":" + (err.message.includes("tea.isAccessibilityReady(appId?)") ? "hint" : "no-hint");
              }
            };
            await checkNotReady("uiTree", () => tea.uiTree());
            await checkNotReady("clickRef", () => warmNode.click());
            await checkNotReady("longPressRef", () => warmNode.click({ durationMs: 700 }));
            await checkNotReady("swipeWithinRef", () => tea.swipe({ direction: "up", within: "@7k2mpq" }));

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
        expect(coldOut).toContain("clickRef: 'app_not_ready:hint'");
        expect(coldOut).toContain("longPressRef: 'app_not_ready:hint'");
        expect(coldOut).toContain("swipeWithinRef: 'app_not_ready:hint'");
        expect(coldOut).toContain("shotW: 1179");
        expect(coldOut).toContain("coordOk: true");
        expect(coldOut).toContain("rawInputOk: true");
        expect(coldOut).toContain("enterOk: true");
        expect(coldOut).toMatch(/isAccessibilityReady x2 ready=false \(\d+\.\ds\)/);
        expect(coldOut).not.toContain("uiTree throttle");
        expect(readinessCalls).toEqual(["com.example.ColdApp", "com.example.ColdApp"]);
        expect(treeCallCount).toBe(1);
        expect(performCalls.every((p) => !("target_app" in p.body))).toBe(true);
        expect(performCalls.find((p) => p.op === "type_text")?.body).toEqual({ text: "abc" });
        expect(server.sessions.getActive()?.lastUiTreeFinishedAtMs).toBeNull();
        expect(coldElapsedMs).toBeLessThan(2000);

        // Readiness updates the session foreground and allows an immediate uiTree().
        appReady = true;
        readinessCalls.length = 0;
        treeCallCount = 0;
        const readyRun = await tools.get("tea_run_code")!({
          description: "Verify readiness updates the session foreground and uiTree runs without throttle",
          code: `
            const rReady = await tea.isAccessibilityReady("com.example.ColdApp");
            const t0 = Date.now();
            const snap = await tea.uiTree();
            const treeMs = Date.now() - t0;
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
        expect(readinessCalls).toEqual(["com.example.ColdApp", null, null]);
        expect(treeCallCount).toBe(1);

        // Verify trace.jsonl records isAccessibilityReady with `appId` (never `target_app`)
        const traceRows = fs
          .readFileSync(path.join(tmp, traceFile), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const readyTraceRows = traceRows.filter((row) => row.op === "isAccessibilityReady");
        expect(readyTraceRows.length).toBeGreaterThanOrEqual(8);
        expect(readyTraceRows.every((row) => row.type === "observe")).toBe(true);
        const okReadyRows = readyTraceRows.filter((row) => row.ok === true);
        expect(okReadyRows.length).toBeGreaterThanOrEqual(8);
        expect(
          okReadyRows.every(
            (row) =>
              typeof row.args === "object" &&
              row.args !== null &&
              !("target_app" in (row.args as Record<string, unknown>)),
          ),
        ).toBe(true);
        expect(
          readyTraceRows.some(
            (row) => (row.args as { appId?: string } | undefined)?.appId === "com.example.ColdApp",
          ),
        ).toBe(true);
        expect(
          readyTraceRows.some(
            (row) =>
              (row.result as { ready?: boolean } | undefined)?.ready === true &&
              row.app === "com.example.ColdApp",
          ),
        ).toBe(true);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("propagates helper warnings from click/longPress/swipe into ActionResult, trace.jsonl, and timeline:", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-warnings-"));
    const harness = createMockHarness();
    harness.trees = [buttonTree("@save01", "@item01")];
    const clickWarning = "click warning ".repeat(12).trim();
    const longPressWarning = "long-press warning";
    const basePerform = harness.provider.perform.bind(harness.provider);
    harness.provider.perform = async (c, op, body) => {
      if (op === "click_element") {
        harness.performs.push({ op, body });
        const held = body.duration_ms !== undefined;
        return JSON.stringify({ ok: true, detail: held ? "pressed" : "clicked", warning: held ? longPressWarning : clickWarning });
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
        goal: "Verify helper action warnings",
        workspace_root: tmp,
      });
      const traceMatch = /Trace log: ([^\n]+)/.exec(textOf(pre));
      expect(traceMatch).toBeTruthy();
      const traceFile = traceMatch![1]!.trim();

      const res = await tools.get("tea_run_code")!({
        description: "Verify warning propagation on click, longPress, and swipe within",
        code: `
          const targets = await tea.uiTree();
          const cRes = await targets.byRef("@save01").click();
          const lpRes = await targets.byRef("@item01").click({ durationMs: 700 });
          const swipe = await tea.swipe({ direction: "up", within: "@list01" });
          inspect({ cRes, lpRes, swipe });
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const out = textOf(res);

      // ActionResult.warning + timeline: [warning: ...]
      expect(out).toContain(`[warning: ${clickWarning}]`);
      expect(out).toContain(`[warning: ${longPressWarning}]`);
      expect(out).toMatch(/swipe: \{ dispatched: true, detail: 'ok' \}/);

      // Verify trace.jsonl captures top-level warning without truncating at 120 chars
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const clickRow = traceRows.find((r) => r.op === "click" && r.warning === clickWarning);
      const longPressRow = traceRows.find((r) => r.op === "click" && r.warning === longPressWarning);
      const swipeRow = traceRows.find(
        (r) => r.op === "swipe" && r.warning === undefined,
      );
      expect(clickRow).toBeDefined();
      expect(longPressRow).toBeDefined();
      expect(swipeRow).toBeDefined();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces strict click timeoutMs 0..500ms validation + trace args logging, platform-aware typeText 2nd-arg error, and rejects stray 2nd args on openApp/pressKey", async () => {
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
                supportsElementRef: true,
              }),
            };
      const server = new TeaServer({
        sessions: new SessionManager(() => provider),
      });
      const tools = createDirectToolHandlers(server);

      try {
        const pre = await tools.get("preflight")!({
          platform,
          goal: `Verify ref click timeout and stray 2nd-arg guards on ${platform}`,
          workspace_root: tmp,
        });
        const { traceFile } = extractPreflightPaths(pre);

        const res = await tools.get("tea_run_code")!({
          description: "Verify strict click timeout bounds, trace logging, and stray 2nd argument rejections",
          code: `
            const timed = (await tea.uiTree()).byRef("@welc01");
            await timed.click();
            await timed.click({ timeoutMs: 0 });
            await timed.click({ timeoutMs: 300 });
            await timed.click({ timeoutMs: 500, durationMs: 700 });

            const capture = async (fn: () => Promise<unknown>) => {
              try {
                await fn();
                return { code: "NO_ERROR", message: "" };
              } catch (err) {
                const e = err as Error & { code?: string };
                return { code: e.code ?? "NONE", message: e.message };
              }
            };

            const timeoutTooHigh = await capture(() => timed.click({ timeoutMs: 501 }));
            const timeoutWayHigh = await capture(() => timed.click({ timeoutMs: 2500 }));
            const timeoutNegative = await capture(() => timed.click({ timeoutMs: -50 }));
            const timeoutFloat = await capture(() => timed.click({ timeoutMs: 12.5 }));
            const timeoutNaN = await capture(() => timed.click({ timeoutMs: Number.NaN }));
            const longPressTimeoutHigh = await capture(() => timed.click({ durationMs: 700, timeoutMs: 900 }));
            const typeTextObjSecond = await capture(() => (tea.typeText as any)({ text: "a" }, {}));
            const openAppObjSecond = await capture(() => (tea.openApp as any)({ appId: "com.example.demo" }, {}));
            const pressKeyObjSecond = await capture(() => (tea.pressKey as any)({ key: "home" }, {}));
            inspect({
              timeoutTooHigh,
              timeoutWayHigh,
              timeoutNegative,
              timeoutFloat,
              timeoutNaN,
              longPressTimeoutHigh,
              typeTextObjSecond,
              openAppObjSecond,
              pressKeyObjSecond,
            });
          `,
        });

        expect(res.isError, textOf(res)).toBe(false);
        const clickTimeouts = harness.performs
          .filter((c) => c.op === "click_element")
          .map((c) => c.body.timeout_ms);
        expect(clickTimeouts).toEqual([0, 0, 300, 500]);

        const traceRows = fs
          .readFileSync(path.join(tmp, traceFile), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const okClicks = traceRows.filter((r) => r.op === "click" && r.ok === true);
        expect(okClicks).toHaveLength(4);
        expect("timeoutMs" in (okClicks[0]!.args as Record<string, unknown>)).toBe(false);
        expect((okClicks[1]!.args as Record<string, unknown>).timeoutMs).toBe(0);
        expect((okClicks[2]!.args as Record<string, unknown>).timeoutMs).toBe(300);
        expect((okClicks[3]!.args as Record<string, unknown>).timeoutMs).toBe(500);

        const out = textOf(res);
        expect(out).toMatch(/typeTextObjSecond:\s*\{/);
        expect(out).toMatch(/openAppObjSecond:\s*\{/);
        expect(out).toMatch(/pressKeyObjSecond:\s*\{/);
        expect(out.match(/code: 'invalid_argument'/g) ?? []).toHaveLength(9);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it.each(["android", "ios-simulator"] as const)(
    "sandbox geometry and bound node actions use the original targets on %s",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-sandbox-geometry-"));
      const harness = createMockHarness();
      harness.trees = [
        [
          "[1080x2400 rotation=0]",
          "[window id=w1 type=app layer=1 bounds=[0,100][1000,2100] focused]",
          "d0 @aaa001 Group [0,100][1000,2100]",
          "d1 @aaa002 Button [10,120][130,220]",
          "d1 @aaa003 Button clipped=bottom [100,2099][101,2100]",
          "d1 View invisible [0,0][0,0]",
          "d1 View",
          "[window id=w2 type=app layer=0 bounds=[66,450][66,450]]",
          "d0 Window [66,450][66,450]",
          "d1 @icon01 Image [0,330][144,468]",
          "[window id=w3 type=system layer=-1 filtered]",
        ].join("\n"),
      ];
      let failure: "stale_element" | "target_occluded" | undefined;
      const provider: DeviceProvider = {
        ...harness.provider,
        platform,
        capabilities: () => ({ ...harness.provider.capabilities(), platform }),
        async perform(c, op, body) {
          const response = await harness.provider.perform(c, op, body);
          if (failure && (op === "click_element" || (op === "resolve_target" && body.ref === "@aaa002"))) {
            throw DeviceError.failure(failure, failure);
          }
          return response;
        },
      };
      const visionCalls: string[] = [];
      const server = new TeaServer({
        sessions: new SessionManager(() => provider),
        jevService: createMockJev(visionCalls),
      });
      const tools = createDirectToolHandlers(server);
      const start = async () => {
        const res = await tools.get("preflight")!({
          platform,
          workspace_root: tmp,
          goal: "Verify sandbox geometry and original node references",
        });
        expect(res.isError, textOf(res)).not.toBe(true);
      };
      const run = async (description: string, code: string) => {
        const res = await tools.get("tea_run_code")!({ description, code });
        const output = textOf(res);
        expect(res.isError, output).toBe(false);
        const json = /inspect\s+(\{.*\})/.exec(output)?.[1];
        expect(json, output).toBeDefined();
        return JSON.parse(json!);
      };

      try {
        await start();
        const geometry = await run(
          "Check local bounds and overlapping candidates",
          `
          const snap = await tea.uiTree({ includeInvisible: true });
          const node = snap.byRef("@aaa002");
          const b = node.bounds;
          const win = node.window.bounds;
          const thin = snap.byRef("@aaa003").bounds;
          const empty = snap.find(n => n.invisible);
          const capture = async (fn) => {
            try { await fn(); return "no_error"; }
            catch (e) { return e.code; }
          };
          inspect(JSON.stringify({
            b, corners: b.corners, point: b.point([100, -15]),
            edges: [b.contains([10,120]), b.contains([130,120]), b.contains([10,220])],
            refs: snap.filter(n => n.bounds?.contains(b.center)).map(n => n.ref),
            windowCenter: win.center, thin: thin.center, inside: thin.contains(thin.center),
            empty: {
              center: empty.bounds.center,
              point: empty.bounds.point([0,0]),
              contains: empty.bounds.contains([0,0]),
            },
            missing: snap.find(n => !n.bounds).bounds === null,
            local: [b.center, b.corners, ...b.corners, b.point([0,0])].every(p => p instanceof Array),
            frozen: [b, b.center, b.corners, ...b.corners].every(Object.isFrozen),
          }));
        `,
        );
        expect(geometry).toEqual({
          b: {
            left: 10,
            top: 120,
            right: 130,
            bottom: 220,
            width: 120,
            height: 100,
            center: [70, 170],
          },
          corners: [
            [10, 120],
            [130, 220],
          ],
          point: [170, 155],
          edges: [true, false, false],
          refs: ["@aaa001", "@aaa002"],
          windowCenter: [500, 1100],
          thin: [100, 2099],
          inside: true,
          empty: { center: null, point: null, contains: false },
          missing: true,
          local: true,
          frozen: true,
        });
        expect(harness.performs).toHaveLength(0);
        expect(harness.treeCalls).toBe(1);

        const clicks = await run(
          "Click across turns and verify source identity",
          `
          const overwrite = Reflect.set(node, "ref", "@aaa003");
          const invent = Reflect.set(empty, "ref", "@aaa003");
          const tap = await node.click();
          await node.click({ offset: [20,-10], timeoutMs: 180, durationMs: 800 });
          inspect(JSON.stringify({
            overwrite, invent, original: snap.byRef("@aaa002") === node && node.ref === "@aaa002",
            absent: !("ref" in empty),
            dispatched: tap.dispatched, missing: await capture(() => empty.click()),
            malformed: await capture(() => node.click({ offset: [1] })),
          }));
        `,
        );
        expect(clicks).toEqual({
          overwrite: false, invent: false, original: true, absent: true,
          dispatched: true,
          missing: "stale_element",
          malformed: "invalid_argument",
        });
        expect(harness.performs.splice(0)).toEqual([
          { op: "click_element", body: { ref: "@aaa002", timeout_ms: 0 } },
          {
            op: "click_element",
            body: {
              ref: "@aaa002",
              timeout_ms: 180,
              duration_ms: 800,
              offset_x: 20,
              offset_y: -10,
            },
          },
        ]);
        for (const code of ["stale_element", "target_occluded"] as const) {
          failure = code;
          const result = await run(
            "Propagate live target failure without retry",
            "inspect(JSON.stringify({ error: await capture(() => node.click()) }));",
          );
          expect(result.error).toBe(code);
          expect(harness.performs.splice(0)).toEqual([
            { op: "click_element", body: { ref: "@aaa002", timeout_ms: 0 } },
          ]);
        }
        failure = undefined;
        expect(harness.treeCalls).toBe(1);

        const movedBox = { left: 40, top: 400, right: 300, bottom: 500 };
        const listBox = { left: 100, top: 100, right: 700, bottom: 900 };
        harness.findResults = [listBox, movedBox, listBox, movedBox].map(bounds => JSON.stringify({ bounds }));
        const live = await run(
          "Use nodes as live regions and drag endpoints, even after the target moved",
          `
          const group = node.parent;
          const local = snap.filter({ matchType: "^But(?=ton)ton$", matchMode: "regex" });
          await tea.scroll({ direction: "up", within: group });
          await tea.swipe({ direction: "down", within: node });
          await tea.drag(group, local[0], { fromOffset: [2,-3], toOffset: [-4,5] });
          await tea.drag(node, [100,200]);
          await tea.drag([20,30], node);
          inspect(JSON.stringify({ hits: local.map(n => n.ref) }));
        `,
        );
        expect(live.hits).toEqual(["@aaa002", "@aaa003"]);
        const groupRef = { op: "resolve_target", body: { ref: "@aaa001" } };
        const nodeRef = { op: "resolve_target", body: { ref: "@aaa002" } };
        const liveCalls = harness.performs.splice(0);
        expect(liveCalls.filter(c => c.op === "resolve_target")).toEqual([
          groupRef, nodeRef, groupRef, nodeRef, nodeRef, nodeRef,
        ]);
        expect(liveCalls.filter(c => c.op === "swipe").map(c => c.body)).toMatchObject([
          { x1: 460, y1: 700, x2: 460, y2: 300, hold_end: true },
          { x1: 196, y1: 425, x2: 196, y2: 475, hold_end: false },
          { x1: 402, y1: 497, x2: 166, y2: 455 },
          { x1: 170, y1: 450, x2: 100, y2: 200 },
          { x1: 20, y1: 30, x2: 170, y2: 450 },
        ]);
        expect(harness.treeCalls).toBe(1);
        failure = "stale_element";
        const stale = await run(
          "Stop on stale region or endpoint without a swipe, new query or retry",
          `inspect(JSON.stringify({
            region: await capture(() => tea.scroll({ direction: "up", within: node })),
            start: await capture(() => tea.drag(node, group)),
            end: await capture(() => tea.drag(group, node)),
          }));`,
        );
        expect(stale).toEqual({ region: "stale_element", start: "stale_element", end: "stale_element" });
        expect(harness.performs.splice(0)).toEqual([nodeRef, nodeRef, groupRef, nodeRef]);
        failure = undefined;
        const invalid = await run(
          "Reject missing refs, copied nodes, query objects and action-only system UI flags",
          `
          const query = { matchText: "Save" };
          const up = { direction: "up" };
          const sys = { includeSystemUi: true };
          const guarded = [];
          for (const fn of [
            () => tea.scroll({ ...up, within: empty }), () => tea.swipe({ ...up, within: empty }),
            () => tea.drag(empty, node), () => tea.drag(node, empty),
            () => tea.scroll({ ...up, within: { ...node } }), () => tea.drag({ ref: node.ref }, node),
            () => tea.click(node.ref), () => tea.click(node.bounds), () => tea.click(null),
            () => tea.click({ kind: "node", ref: node.ref }), () => tea.click([1]),
            () => tea.click([1, 2], { timeoutMs: 200 }),
            () => tea.click(query), () => tea.click(node), () => tea.scroll({ ...up, within: query }),
            () => tea.swipe({ ...up, within: query }), () => tea.drag(node, query), () => tea.drag(query, node),
            () => node.click(sys), () => tea.scroll({ ...up, within: b, ...sys }),
            () => tea.swipe({ ...up, ...sys }), () => tea.drag(group, node, sys),
          ]) guarded.push(await capture(fn));
          inspect(JSON.stringify({ guarded }));
          `,
        );
        expect(invalid.guarded).toEqual([
          ...Array(4).fill("stale_element"), ...Array(18).fill("invalid_argument"),
        ]);
        expect(harness.performs).toHaveLength(0);
        expect(harness.treeCalls).toBe(1);

        const windowSafety = await run(
          "Never expand an empty or unknown window into a screen gesture",
          `
          const overlay = snap.windows[1], unknown = snap.windows[2];
          const rejected = [];
          for (const action of [tea.scroll, tea.swipe]) {
            for (const within of [overlay.bounds, overlay.roots[0].bounds, unknown.bounds]) {
              rejected.push(await capture(() => action({ direction: "up", within })));
            }
          }
          inspect(JSON.stringify({
            corners: overlay.bounds.corners, root: overlay.roots[0].bounds.corners,
            center: overlay.bounds.center, offset: overlay.bounds.point([4,5]),
            inside: overlay.bounds.contains([66,450]), unknown: unknown.bounds,
            child: overlay.find({ visible: true })?.ref, rejected,
          }));
        `,
        );
        expect(windowSafety).toEqual({
          corners: [[66,450],[66,450]], root: [[66,450],[66,450]],
          center: null, offset: null, inside: false, unknown: null,
          child: "@icon01", rejected: Array(6).fill("invalid_argument"),
        });
        expect(harness.performs).toHaveLength(0);
        expect(harness.treeCalls).toBe(1);
        const gestures = await run(
          "Distinguish absent and invalid gesture regions",
          `
          const errors = [];
          for (const action of [tea.scroll, tea.swipe]) {
            for (const within of [undefined, null, empty.bounds, {...b}]) {
              errors.push(await capture(() => action({direction:"up", within})));
            }
            const inherited = Object.assign(Object.create({ within: b }), { direction: "up" });
            const hidden = Object.defineProperty({ direction: "up" }, "within", {value: b});
            for (const opts of [inherited, hidden, {direction:"up", get within() { return b; }}]) {
              errors.push(await capture(() => action(opts)));
            }
          }
          await tea.scroll({ direction: "up", within: b });
          await tea.swipe({ direction: "down", within: win });
          await tea.scroll({ direction: "up" });
          inspect(JSON.stringify({ errors }));
        `,
        );
        expect(gestures.errors).toEqual(Array(14).fill("invalid_argument"));
        expect(harness.performs.splice(0)).toMatchObject([
          { op: "swipe", body: { x1: 82, y1: 195, x2: 82, y2: 145, hold_end: true } },
          { op: "swipe", body: { x1: 600, y1: 600, x2: 600, y2: 1600, hold_end: false } },
          { op: "swipe", body: { x1: 648, y1: 1800, x2: 648, y2: 600, hold_end: true } },
        ]);

        const visual = await run(
          "Reuse single and batch visual bounds",
          `
          const shot = await tea.screenshot();
          const found = await tea.fastFindByImage(shot, "send");
          const results = await tea.fastFindByImage({
            shot, targets: { send: "send", missing: "MISSING", refused: "REFUSED" }
          });
          await tea.swipe({ direction: "up", within: found.bounds });
          await tea.click(results.send.bounds.center);
          inspect(JSON.stringify({
            center: found.bounds.center, old: found.center, box: found.box,
            serializedBounds: Object.hasOwn(JSON.parse(JSON.stringify(found)), "bounds"),
            corners: results.send.bounds.corners, inside: results.send.bounds.contains(found.bounds.center),
            missing: !results.missing.bounds, refused: !results.refused.bounds,
            missScroll: await capture(() => tea.scroll({direction:"up", within:results.missing.bounds})),
            fullResult: await capture(() => tea.click(results.send)),
            missClick: await capture(() => tea.click(results.missing.bounds?.center)),
            refusedClick: await capture(() => tea.click(results.refused)),
          }));
        `,
        );
        expect(visual).toEqual({
          center: [540, 1200],
          old: { x: 540, y: 1200 },
          serializedBounds: false,
          box: { left: 432, top: 960, right: 648, bottom: 1440 },
          corners: [
            [432, 960],
            [648, 1440],
          ],
          inside: true,
          missing: true,
          refused: true,
          missScroll: "invalid_argument",
          fullResult: "invalid_argument",
          missClick: "invalid_argument",
          refusedClick: "invalid_argument",
        });
        expect(visionCalls).toHaveLength(2);
        expect(harness.performs).toMatchObject([
          { op: "swipe", body: { y1: 1320, y2: 1080, hold_end: false } },
          {
            op: "click_screen",
            body: { x: 540, y: 1200, expected_width: 1080, expected_height: 2400 },
          },
        ]);

        await start();
        const reset = await run(
          "Drop live node handles after replacement",
          "inspect(JSON.stringify({ node: typeof node, found: typeof found }));",
        );
        expect(reset).toEqual({ node: "undefined", found: "undefined" });
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("keeps refs internal to node clicks and validates stale targets and options on both platforms", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-short-ref-"));
    const androidHarness = createMockHarness();
    androidHarness.trees = [buttonTree("@7k2mpq")];
    const androidBasePerform = androidHarness.provider.perform.bind(androidHarness.provider);
    androidHarness.provider.perform = async (c, op, body) => {
      if (op === "resolve_target") {
        await androidBasePerform(c, op, body);
        return JSON.stringify({
          ok: true,
          bounds: { left: 0, top: 800, right: 1080, bottom: 1400 },
          detail: `resolved ${String(body.ref)}`,
        });
      }
      return androidBasePerform(c, op, body);
    };
    const iosHarness = createMockHarness();
    const iosPerform = iosHarness.provider.perform.bind(iosHarness.provider);
    let staleNextRef = false;
    const iosProvider: DeviceProvider = {
      ...iosHarness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      tree: async () => ({
        tree: [
          "[1206x2622 rotation=0]",
          'd0 @a1b2c3 Application app-id="com.example.Wallet" [0,0][1206,2622]',
          'd1 @7k2mpq Link text="Diamonds" [798,315][1011,375]',
          'd1 StaticText text="Plain" [40,400][200,450]',
        ].join("\n"),
        page: "com.example.Wallet",
      }),
      perform: async (c, op, body) => {
        if (staleNextRef && (op === "click_element" || op === "resolve_target")) {
          staleNextRef = false;
          throw DeviceError.failure(
            "stale_element",
            `Element '${String(body.ref)}' is no longer present or visible in the current UI.`,
          );
        }
        if (op === "resolve_target") {
          await iosPerform(c, op, body);
          return JSON.stringify({
            ok: true,
            bounds: { left: 0, top: 1000, right: 1200, bottom: 1300 },
            detail: `resolved ${String(body.ref)} type=ScrollView bounds=[0,1000][1200,1300]`,
          });
        }
        return iosPerform(c, op, body);
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidHarness.provider : iosProvider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Android supports short-hash ref click, longPress, and swipe within ref
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android short-hash ref targeting",
        workspace_root: tmp,
      });
      const androidRes = await tools.get("tea_run_code")!({
        description: "Verify Android short-hash ref click and swipe within ref",
        code: `
          await (await tea.uiTree()).byRef("@7k2mpq").click();
          await tea.swipe({ direction: "left", within: "@9b4x2m" });
          const cap = async (fn: () => Promise<unknown>) => {
            try { await fn(); return "OK"; }
            catch (err) { return (err as { code?: string }).code ?? "ERR"; }
          };
          inspect({
            legacyObjRef: await cap(() => (tea.click as any)({ ref: "@7k2mpq" })),
            legacySeqRef: await cap(() => tea.click("@e9")),
          });
        `,
      });
      expect(androidRes.isError, textOf(androidRes)).toBe(false);
      expect(textOf(androidRes)).toContain("legacyObjRef: 'invalid_argument'");
      expect(textOf(androidRes)).toContain("legacySeqRef: 'invalid_argument'");
      expect(androidHarness.performs.map((p) => p.op)).toEqual([
        "click_element",
        "resolve_target",
        "swipe",
      ]);
      expect(androidHarness.performs[0]?.body).toEqual({ ref: "@7k2mpq", timeout_ms: 0 });
      expect(androidHarness.performs[1]?.body).toEqual({ ref: "@9b4x2m" });

      // 2. Node clicks retain the selected reference and validate options.
      const preIos = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS short-hash ref click, longPress, validation, and stale_element",
        workspace_root: tmp,
      });
      const { traceFile } = extractPreflightPaths(preIos);

      const iosRes = await tools.get("tea_run_code")!({
        description: "Verify iOS short-hash uiTree, ref click/longPress, and validation errors",
        code: `
          const snap = await tea.uiTree();
          const diamonds = snap.find((n) => n.tag === "Link" && n.text === "Diamonds");
          const plain = snap.find((n) => n.text === "Plain");
          await diamonds!.click();
          await diamonds!.click({ durationMs: 700, timeoutMs: 250 });

          const capture = async (fn: () => Promise<unknown>) => {
            try {
              await fn();
              return { code: "NO_ERROR", message: "" };
            } catch (err) {
              const e = err as Error & { code?: string };
              return { code: e.code ?? "NONE", message: e.message };
            }
          };

          const badFormatNoAt = await capture(() => tea.click("7k2mpq"));
          const badFormatLegacy = await capture(() => tea.click("@e9"));
          const badFormatUpper = await capture(() => tea.click("@7K2MPQ"));
          const badFormatShort = await capture(() => tea.click("@7k2mp"));
          const badFormatLong = await capture(() => tea.click("@123456789"));
          const legacyObjRef = await capture(() => (tea.click as any)({ ref: "@7k2mpq" }));
          const mixIncludeSys = await capture(() => diamonds!.click({ includeSystemUi: true } as any));
          const unknownKey = await capture(() => diamonds!.click({ foo: 1 } as any));
          const refTimeoutTooHigh = await capture(() => diamonds!.click({ timeoutMs: 501 }));

          inspect({
            diamondsRef: diamonds?.ref,
            plainHasRef: plain ? ("ref" in plain) : null,
            badFormatNoAt: badFormatNoAt.code,
            badFormatLegacy: badFormatLegacy.code,
            badFormatUpper: badFormatUpper.code,
            badFormatShort: badFormatShort.code,
            badFormatLong: badFormatLong.code,
            legacyObjRef: legacyObjRef.code,
            mixIncludeSys: mixIncludeSys.code,
            unknownKey: unknownKey.code,
            refTimeoutTooHigh: refTimeoutTooHigh.code,
          });
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      const iosOut = textOf(iosRes);
      expect(iosOut).toContain("diamondsRef: '@7k2mpq'");
      expect(iosOut).toContain("plainHasRef: false");
      expect(iosOut).toMatch(/>>> click\("@7k2mpq"\)\s+ok \d+\.\ds/);
      expect(iosOut).toMatch(/>>> click\("@7k2mpq", durationMs=700\)\s+ok \d+\.\ds/);
      expect(iosOut).toMatch(/uiTree\s+.*\(4 lines\) {2}\d+\.\ds/);
      for (const k of [
        "badFormatNoAt",
        "badFormatLegacy",
        "badFormatUpper",
        "badFormatShort",
        "badFormatLong",
        "legacyObjRef",
        "mixIncludeSys",
        "unknownKey",
        "refTimeoutTooHigh",
      ]) {
        expect(iosOut).toContain(`${k}: 'invalid_argument'`);
      }

      expect(iosHarness.performs).toEqual([
        {
          op: "click_element",
          body: { ref: "@7k2mpq", timeout_ms: 0 },
        },
        {
          op: "click_element",
          body: { ref: "@7k2mpq", timeout_ms: 250, duration_ms: 700 },
        },
      ]);

      // Verify stale_element propagation + recovery guidance
      staleNextRef = true;
      const staleRes = await tools.get("tea_run_code")!({
        description: "Verify stale_element error propagation",
        code: `await diamonds!.click();`,
      });
      expect(staleRes.isError).toBe(false);
      const staleOut = textOf(staleRes);
      expect(staleOut).toContain("[stale_element] op=click | target=@7k2mpq");
      expect(staleOut).toContain("tea.uiTree()");
      expect(staleOut).toContain("intended target");
      expect(staleOut).toMatch(/>>> click\("@7k2mpq"\)\s+error stale_element \d+\.\ds/);

      // Verify swipe({ direction, within: "@9b4x2m" }) resolves live bounds via POST /resolve_target,
      // dispatches swipe within bounds, rejects invalid combinations, and propagates stale_element.
      const swipeRefRes = await tools.get("tea_run_code")!({
        description: "Verify iOS swipe within ref and relative savedPath",
        code: `
          const snap2 = await tea.uiTree();
          const shot2 = await tea.screenshot();
          await tea.swipe({ direction: "left", within: "@9b4x2m", distance: 60 });

          const catchCode = async (fn: () => Promise<unknown>) => {
            try { await fn(); return "NO_ERROR"; } catch (e: any) { return e.code ?? "NONE"; }
          };
          inspect({
            treeSavedRel: snap2.savedPath,
            shotSavedRel: shot2.savedPath,
            mixSys: await catchCode(() => tea.swipe({ direction: "left", within: "@9b4x2m", includeSystemUi: true } as any)),
            legacyWithinObj: await catchCode(() => tea.swipe({ direction: "left", within: { ref: "@9b4x2m" } } as any)),
            badRef: await catchCode(() => tea.swipe({ direction: "left", within: "@e0" } as any)),
          });
        `,
      });
      expect(swipeRefRes.isError, textOf(swipeRefRes)).toBe(false);
      const swipeRefOut = textOf(swipeRefRes);
      expect(swipeRefOut).toMatch(/>>> swipe\(left, within="@9b4x2m"\)\s+ok \d+\.\ds/);
      expect(swipeRefOut).toContain("mixSys: 'invalid_argument'");
      expect(swipeRefOut).toContain("legacyWithinObj: 'invalid_argument'");
      expect(swipeRefOut).toContain("badRef: 'invalid_argument'");
      expect(swipeRefOut).toMatch(/treeSavedRel: 'runs\/[^/]+\/trees\/.*\.txt'/);
      expect(swipeRefOut).toMatch(/shotSavedRel: 'runs\/[^/]+\/shots\/.*\.(jpg|png)'/);
      expect(swipeRefOut).not.toContain(tmp);

      const swipeRefOps = iosHarness.performs.slice(2);
      expect(swipeRefOps).toHaveLength(2);
      expect(swipeRefOps[0]).toEqual({ op: "resolve_target", body: { ref: "@9b4x2m" } });
      expect(swipeRefOps[1]!.op).toBe("swipe");
      expect(swipeRefOps[1]!.body).toMatchObject({
        x1: 960,
        y1: 1150,
        x2: 240,
        y2: 1150,
      });

      staleNextRef = true;
      const staleSwipeRes = await tools.get("tea_run_code")!({
        description: "Verify stale_element on swipe within ref",
        code: `await tea.swipe({ direction: "left", within: "@9b4x2m" });`,
      });
      expect(staleSwipeRes.isError).toBe(false);
      const staleSwipeOut = textOf(staleSwipeRes);
      expect(staleSwipeOut).toContain("[stale_element] op=swipe | target=@9b4x2m");
      expect(staleSwipeOut).toMatch(/>>> swipe\(left, within="@9b4x2m"\)\s+error stale_element \d+\.\ds/);

      // Verify trace.jsonl records ref and explicit vs omitted timeoutMs cleanly
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const refClicks = traceRows.filter(
        (r) =>
          r.op === "click" &&
          (r.args as Record<string, unknown>)?.ref === "@7k2mpq" &&
          (r.ok === true || r.error_code === "stale_element"),
      );
      expect(refClicks).toHaveLength(3);
      expect(refClicks[0]!.args).toEqual({ ref: "@7k2mpq" });
      expect(refClicks[1]!.args).toEqual({
        ref: "@7k2mpq",
        durationMs: 700,
        timeoutMs: 250,
      });
      expect(refClicks[2]!.ok).toBe(false);
      expect(refClicks[2]!.error_code).toBe("stale_element");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("writes timeline: and trace.jsonl verbatim without any string, array, or object truncation while omitting binary/tree blobs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-no-trunc-"));
    const longReadyDetail =
      "Target app 'com.example.heavyapp' accessibility probe timed out after 0.35s; app main thread is still busy starting up with extra diagnostic tail " +
      "R".repeat(80) +
      "-END-READY";
    const longWarning = `example warning (${"W".repeat(380)}-END-WARN)`;
    const longActionDetail = `dispatched-detail-${"D".repeat(350)}-END-DETAIL`;
    const longErrorDetail = `device-error-message-${"E".repeat(420)}-END-ERR`;
    const longQuery = `query-${"Q".repeat(200)}-END-QUERY`;
    const longUrl = `https://example.com/path/${"u".repeat(220)}?end=1`;
    const longDesc = `coord-desc-${"C".repeat(220)}-END-DESC`;
    const longText = `typed-text-${"T".repeat(220)}-END-TEXT`;
    const longClip = `clip-text-${"K".repeat(220)}-END-CLIP`;
    const longInvalidRef = `@bad_${"X".repeat(90)}-END-REF`;
    const longPolledEventDetail = `polled-event-${"P".repeat(420)}-END-POLLED`;
    const longPassiveEventDetail = `passive-event-${"M".repeat(420)}-END-PASSIVE`;
    const longLandingNote = `landing-note-${"N".repeat(650)}-END-NOTE`;
    const longInspectLineA = `inspect-line-a-${"A".repeat(700)}-END-A`;
    const longInspectLineB = `inspect-line-b-${"B".repeat(700)}-END-B`;
    const longInspectLineC = `inspect-line-c-${"C".repeat(700)}-END-C`;
    const longInspectLineD = `inspect-line-d-${"D".repeat(700)}-END-D`;
    const longCodePadding = `// ${"Z".repeat(4600)}-END-CODE`;

    const harness = createMockHarness();
    const basePerform = harness.provider.perform.bind(harness.provider);
    let failNextClickWithLongError = false;
    const iosProvider: DeviceProvider = {
      ...harness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      isAccessibilityReady: async () => ({
        ready: false,
        app: "com.example.heavyapp",
        detail: longReadyDetail,
      }),
      perform: async (c, op, body) => {
        if (op === "click_element" && failNextClickWithLongError) {
          failNextClickWithLongError = false;
          throw DeviceError.failure("element_not_found", longErrorDetail);
        }
        if (op === "click_screen") {
          harness.performs.push({ op, body });
          return JSON.stringify({ ok: true, detail: longActionDetail, warning: longWarning });
        }
        return basePerform(c, op, body);
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify zero truncation in timeline and trace.jsonl",
        workspace_root: tmp,
      });
      expect(pre.isError, textOf(pre)).toBeFalsy();
      const traceMatch = /Trace log: ([^\n]+)/.exec(textOf(pre));
      expect(traceMatch).toBeTruthy();
      const traceFile = traceMatch![1]!.trim();

      // 1. Single isAccessibilityReady ready=false poll + long args/warning/code/inspected_text/polled event
      harness.pendingEvents.push({
        epochMs: Date.now(),
        kind: "notification",
        pkg: "com.example.heavyapp",
        component: null,
        pid: null,
        detail: longPolledEventDetail,
      });
      const mainCode = [
        longCodePadding,
        `await tea.isAccessibilityReady();`,
        `await tea.listApps({ query: ${JSON.stringify(longQuery)} });`,
        `await tea.openUrl(${JSON.stringify(longUrl)});`,
        `await tea.click([120, 240], { description: ${JSON.stringify(longDesc)} });`,
        `await tea.typeText(${JSON.stringify(longText)});`,
        `await tea.setClipboard(${JSON.stringify(longClip)});`,
        `try { await tea.click(${JSON.stringify(longInvalidRef)}); } catch {}`,
        `const bigObj: Record<string, unknown> = { tree: "SHOULD_SKIP_TREE", matches: "SHOULD_SKIP_MATCHES", bytes: new Uint8Array([1, 2, 3]), nested: { l1: { l2: { l3: { l4: "deep-value-preserved" } } } }, list: Array.from({ length: 15 }, (_, i) => "item-" + i) };`,
        `for (let i = 0; i < 25; i += 1) bigObj["k" + i] = "v" + i;`,
        `try { await tea.click(bigObj as any); } catch {}`,
        `inspect(${JSON.stringify(longInspectLineA)});`,
        `inspect(${JSON.stringify(longInspectLineB)});`,
        `inspect(${JSON.stringify(longInspectLineC)});`,
        `inspect(${JSON.stringify(longInspectLineD)});`,
      ].join("\n");

      const run1 = await tools.get("tea_run_code")!({
        description: "Exercise all trace fields without truncation",
        code: mainCode,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);

      // timeline: must render full isAccessibilityReady detail & full fallback action labels (never truncated!)
      expect(out1).toContain(longReadyDetail);
      expect(out1).toMatch(/ready=false \(Target app 'com\.example\.heavyapp' is still not ready \(elapsed \d+\.\ds since first check, \d+\.\ds remaining before run timeout; /);
      expect(out1).toContain(`click(${JSON.stringify(longInvalidRef)})`);
      expect(out1).not.toContain("...(truncated, total");

      // 2. Long device error -> untruncated error_msg & run_code_end.error
      failNextClickWithLongError = true;
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify long error verbatim in trace",
        code: `await (await tea.uiTree()).byRef("@welc01").click();`,
      });
      expect(run2.isError).toBe(false);

      // 3. Passive buffered event (>300 chars) drained on pure-JS turn
      harness.pendingBufferedEvents.push({
        hostEpochMs: Date.now(),
        detail: longPassiveEventDetail,
      });
      const run3 = await tools.get("tea_run_code")!({
        description: "Drain long passive event verbatim",
        code: `inspect("passive-drain-turn");`,
      });
      expect(run3.isError, textOf(run3)).toBe(false);

      // 4. Long landing note (>500 chars)
      const land = await tools.get("landing")!({
        reason: "completed",
        note: longLandingNote,
      });
      expect(land.isError, textOf(land)).toBeFalsy();

      const rawTrace = fs.readFileSync(path.join(tmp, traceFile), "utf8");
      expect(rawTrace).not.toContain("...(truncated, total");
      const rows = rawTrace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      // run_code_start.code (>4000 chars) verbatim
      const start1 = rows.find((r) => r.type === "run_code_start" && r.run_code_id === 1)!;
      expect(start1.code).toBe(mainCode);

      // run_code_end.inspected_text (>2000 total, >500 per line) verbatim
      const end1 = rows.find((r) => r.type === "run_code_end" && r.run_code_id === 1)!;
      expect(end1.inspected_text).toEqual([
        longInspectLineA,
        longInspectLineB,
        longInspectLineC,
        longInspectLineD,
      ]);

      // isAccessibilityReady trace result preserves underlying detail verbatim alongside elapsedMs & remainingMs
      const readyRow = rows.find((r) => r.op === "isAccessibilityReady")!;
      const readyResult = readyRow.result as {
        ready?: boolean;
        elapsedMs?: number;
        remainingMs?: number;
        detail?: string;
      };
      expect(readyResult.ready).toBe(false);
      expect(typeof readyResult.elapsedMs).toBe("number");
      expect(typeof readyResult.remainingMs).toBe("number");
      expect(readyResult.detail).toContain(longReadyDetail);

      // Long args + warning + result.detail + result.warning verbatim
      const listRow = rows.find((r) => r.op === "listApps")!;
      expect((listRow.args as { query?: string }).query).toBe(longQuery);
      const urlRow = rows.find((r) => r.op === "openUrl")!;
      expect((urlRow.args as { url?: string }).url).toBe(longUrl);
      const coordClickRow = rows.find((r) => r.op === "click" && r.ok === true)!;
      expect((coordClickRow.args as { description?: string }).description).toBe(longDesc);
      expect(coordClickRow.warning).toBe(longWarning);
      expect((coordClickRow.result as { detail?: string; warning?: string }).detail).toBe(longActionDetail);
      expect((coordClickRow.result as { detail?: string; warning?: string }).warning).toBe(longWarning);
      const typeRow = rows.find((r) => r.op === "typeText")!;
      expect((typeRow.args as { text?: string }).text).toBe(longText);
      const clipRow = rows.find((r) => r.op === "setClipboard")!;
      expect((clipRow.args as { text?: string }).text).toBe(longClip);

      // Deep object / >10 array / >20 keys preserved while tree/matches/bytes are omitted
      const bigArgClick = rows.find(
        (r) =>
          r.op === "click" &&
          r.ok === false &&
          Boolean((r.args as { point?: Record<string, unknown> } | undefined)?.point?.k24),
      )!;
      const bigArgs = (bigArgClick.args as { point: Record<string, unknown> }).point;
      expect("tree" in bigArgs).toBe(false);
      expect("matches" in bigArgs).toBe(false);
      expect("bytes" in bigArgs).toBe(false);
      expect(bigArgs.k24).toBe("v24");
      expect((bigArgs.list as string[])).toHaveLength(15);
      expect((bigArgs.list as string[])[14]).toBe("item-14");
      expect(
        ((((bigArgs.nested as Record<string, unknown>).l1 as Record<string, unknown>).l2 as Record<string, unknown>).l3 as Record<string, unknown>).l4,
      ).toBe("deep-value-preserved");

      // Long error_msg and run_code_end.error verbatim
      const failedClickRow = rows.find(
        (r) => r.op === "click" && r.error_code === "element_not_found",
      )!;
      expect(String(failedClickRow.error_msg)).toContain(longErrorDetail);
      const end2 = rows.find((r) => r.type === "run_code_end" && r.run_code_id === 2)!;
      expect(String(end2.error)).toContain(longErrorDetail);

      // Both polled and passively drained events (>300 chars) verbatim
      const polledEvRow = rows.find(
        (r) => r.type === "event" && r.kind === "notification",
      )!;
      expect(polledEvRow.detail).toBe(longPolledEventDetail);
      const passiveEvRow = rows.find(
        (r) => r.type === "event" && r.kind === "user_interaction",
      )!;
      expect(passiveEvRow.detail).toBe(longPassiveEventDetail);

      // session_end.note (>500 chars) verbatim
      const endSessionRow = rows.find((r) => r.type === "session_end")!;
      expect(endSessionRow.note).toBe(longLandingNote);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("sanitizeTraceValue preserves Error, Date, RegExp, Map, Set, BigInt, marks ArrayBuffer/SharedArrayBuffer/TypedArray as [Binary], and breaks cycles without truncating", () => {
    const customErr = Object.assign(new TypeError("invalid payload"), {
      code: "E_CUSTOM",
      cause: new Error("root cause"),
      bytes: Buffer.from([9, 8]),
    });
    const cyclicObj: Record<string, unknown> = { ok: true };
    cyclicObj.self = cyclicObj;
    const cyclicErr = new Error("loop") as Error & { cause?: unknown };
    cyclicErr.cause = cyclicErr;

    const input = {
      err: customErr,
      cyclicErr,
      cyclicObj,
      validDate: new Date("2026-12-13T05:30:00.000Z"),
      invalidDate: new Date(Number.NaN),
      regex: /hello-\d+/gi,
      arrBuf: new ArrayBuffer(8),
      sharedBuf: new SharedArrayBuffer(4),
      typedArr: new Uint8Array([1, 2, 3]),
      nodeBuf: Buffer.from("raw"),
      big: 9007199254740993n,
      map: new Map<unknown, unknown>([["k", /abc/]]),
      set: new Set<unknown>(["a", 123n]),
      tree: "SKIP_ME",
      matches: "SKIP_ME",
      bytes: "SKIP_ME",
      longStr: "X".repeat(2000),
    };

    const sanitized = sanitizeTraceValue(input) as Record<string, unknown>;
    expect("tree" in sanitized).toBe(false);
    expect("matches" in sanitized).toBe(false);
    expect("bytes" in sanitized).toBe(false);
    expect(sanitized.err).toEqual({
      name: "TypeError",
      message: "invalid payload",
      code: "E_CUSTOM",
      cause: { name: "Error", message: "root cause" },
    });
    expect(sanitized.cyclicErr).toEqual({
      name: "Error",
      message: "loop",
      cause: "[Circular]",
    });
    expect(sanitized.cyclicObj).toEqual({ ok: true, self: "[Circular]" });
    expect(sanitized.validDate).toBe("2026-12-13T05:30:00.000Z");
    expect(sanitized.invalidDate).toBe("Invalid Date");
    expect(sanitized.regex).toBe("/hello-\\d+/gi");
    expect(sanitized.arrBuf).toBe("[Binary]");
    expect(sanitized.sharedBuf).toBe("[Binary]");
    expect(sanitized.typedArr).toBe("[Binary]");
    expect(sanitized.nodeBuf).toBe("[Binary]");
    expect(sanitized.big).toBe("9007199254740993");
    expect(sanitized.map).toEqual([["k", "/abc/"]]);
    expect(sanitized.set).toEqual(["a", "123"]);
    expect(sanitized.longStr).toBe("X".repeat(2000));
    expect(() => JSON.stringify(sanitized)).not.toThrow();
  });

  it("live-reads hardwareKeyboardConnected on ios-simulator getCapabilities() and omits it elsewhere (A1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-caps-hwkb-"));
    let hwKbState: boolean | null = true;
    const makeProvider = (platform: TargetPlatform): DeviceProvider => {
      const h = createMockHarness();
      return {
        ...h.provider,
        platform,
        capabilities: () =>
          platform === "android"
            ? {
                platform: "android",
                supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
                supportsAppEntry: true,
                supportsInputAppend: true,
                supportsElementRef: false,
              }
            : {
                platform,
                supportedKeys: ["home", "enter", "backspace"],
                supportsAppEntry: false,
                supportsInputAppend: false,
                supportsElementRef: true,
              },
        ...(platform === "ios-simulator"
          ? {
              runtimeInfo: async () => ({ hardwareKeyboardConnected: hwKbState }),
            }
          : {}),
      };
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) => makeProvider(platform)),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Offline: hardwareKeyboardConnected key is omitted
      const offRes = await tools.get("tea_run_code")!({
        description: "Verify offline getCapabilities omits hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c });`,
      });
      expect(offRes.isError, textOf(offRes)).toBe(false);
      expect(textOf(offRes)).toContain("hasKey: false");

      // 2. Android: hardwareKeyboardConnected key is omitted
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android getCapabilities omits hardwareKeyboardConnected",
        workspace_root: tmp,
      });
      const andRes = await tools.get("tea_run_code")!({
        description: "Verify Android getCapabilities omits hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c });`,
      });
      expect(andRes.isError, textOf(andRes)).toBe(false);
      expect(textOf(andRes)).toContain("hasKey: false");

      // 3. ios-device: hardwareKeyboardConnected key is omitted
      await server.sessions.start({
        platform: "ios-device",
        goal: "Verify ios-device getCapabilities omits hardwareKeyboardConnected",
        workspace_root: tmp,
      });
      const devRes = await tools.get("tea_run_code")!({
        description: "Verify ios-device getCapabilities omits hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c });`,
      });
      expect(devRes.isError, textOf(devRes)).toBe(false);
      expect(textOf(devRes)).toContain("hasKey: false");

      // 4. ios-simulator: live-reads true -> false -> null without restarting session
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify ios-simulator live hardwareKeyboardConnected in getCapabilities",
        workspace_root: tmp,
      });
      const simRes1 = await tools.get("tea_run_code")!({
        description: "Read true hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c, val: (c as any).hardwareKeyboardConnected });`,
      });
      expect(simRes1.isError, textOf(simRes1)).toBe(false);
      expect(textOf(simRes1)).toContain("hasKey: true");
      expect(textOf(simRes1)).toContain("val: true");

      hwKbState = false;
      const simRes2 = await tools.get("tea_run_code")!({
        description: "Read flipped false hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ val: (c as any).hardwareKeyboardConnected });`,
      });
      expect(simRes2.isError, textOf(simRes2)).toBe(false);
      expect(textOf(simRes2)).toContain("val: false");

      hwKbState = null;
      const simRes3 = await tools.get("tea_run_code")!({
        description: "Read null hardwareKeyboardConnected when unreadable",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c, val: (c as any).hardwareKeyboardConnected });`,
      });
      expect(simRes3.isError, textOf(simRes3)).toBe(false);
      expect(textOf(simRes3)).toContain("hasKey: true");
      expect(textOf(simRes3)).toContain("val: null");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("decouples iOS trackedPackages while keeping Android openApp tracking and surfaces untracked iOS watchdogs (P0-3)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-p0-3-tracked-"));
    const androidHarness = createMockHarness();
    const iosHarness = createMockHarness();
    const iosProvider: DeviceProvider = {
      ...iosHarness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      page: async () => "com.example.InitialApp",
      tree: async () => ({
        tree: '[1179x2556 rotation=0]\n- Application app-id="com.example.TappedApp" [0,0][1179,2556]',
        page: "com.example.TappedApp",
      }),
      launch: async (_c, appId) => appId,
      uiSignals: async () => ({
        nowEpochMs: Date.now(),
        keyboardVisible: false,
        activeApp: "com.example.RedirectedApp",
        events: [],
      }),
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidHarness.provider : iosProvider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // Android openApp still records trackedPackages
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android still tracks launched packages",
        workspace_root: tmp,
      });
      await tools.get("tea_run_code")!({
        description: "Launch Android app",
        code: `await tea.openApp("com.demo.android");`,
      });
      expect(server.sessions.getActive()!.trackedPackages.has("com.demo.android")).toBe(true);

      // iOS preflight + openApp + uiTree + pollDeviceEvents leave trackedPackages empty and surface watchdogs
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS never populates trackedPackages",
        workspace_root: tmp,
      });
      iosHarness.pendingWatchdogs.push({
        timestampMs: Date.now(),
        app: "com.thirdparty.RedirectTarget",
        pid: 4242,
        terminationCode: "0x8badf00d",
        reason: "scene-create timeout",
        stack: ["0 UIKitCore 0x1"],
      });
      const iosRes = await tools.get("tea_run_code")!({
        description: "Open iOS app and read tree with watchdog event",
        code: `
          await tea.openApp("com.example.LaunchedApp");
          await tea.uiTree();
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      expect(textOf(iosRes)).toContain("watchdog");
      expect(textOf(iosRes)).toContain("com.thirdparty.RedirectTarget");
      expect(server.sessions.getActive()!.trackedPackages.size).toBe(0);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("refreshes live displayMetrics on swipe without mutating observation.geometry, clears geometry on screen_geometry_changed, and routes swipe({ within }) via POST /resolve_target", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-p14-p15-p213-"));
    const harness = createMockHarness();
    let failNextClickWithGeomChanged = false;
    const resolveTargetBodies: Array<Record<string, unknown>> = [];

    const origPerform = harness.provider.perform.bind(harness.provider);
    const iosProvider: DeviceProvider = {
      ...harness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      perform: async (c, op, body) => {
        if (op === "resolve_target") {
          resolveTargetBodies.push(body);
          return JSON.stringify({
            ok: true,
            bounds: { left: 0, top: 100, right: 2400, bottom: 1000 },
            detail: "resolved feed",
          });
        }
        if (op === "click_screen" && failNextClickWithGeomChanged) {
          failNextClickWithGeomChanged = false;
          harness.performs.push({ op, body });
          throw DeviceError.failure("screen_geometry_changed", "Rotated from portrait to landscape");
        }
        return origPerform(c, op, body);
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify live displayMetrics, geometry clearing, and swipe within via resolve_target",
        workspace_root: tmp,
      });

      // 1. Establish session.geometry = 1080x2400 via uiTree(), then rotate displayMetrics to 2400x1080
      await tools.get("tea_run_code")!({
        description: "Capture initial portrait tree",
        code: `await tea.uiTree();`,
      });
      const session = server.sessions.getActive()!;
      expect(session.geometry).toEqual({ width: 1080, height: 2400 });

      harness.displayMetrics = { width: 2400, height: 1080 };
      harness.treeCalls = 0;
      harness.performs.length = 0;
      failNextClickWithGeomChanged = true;

      // Swipe uses fresh 2400x1080 displayMetrics with ZERO provider.tree() calls and WITHOUT overwriting session.geometry;
      // subsequent stale click([100, 200]) still carries expected 1080x2400 and clears session.geometry on screen_geometry_changed!
      const rotRes = await tools.get("tea_run_code")!({
        description: "Swipe after rotation then verify stale coordinate click still sends old expected geometry",
        code: `
          await tea.swipe({ direction: "up" });
          let clickCode = "";
          try {
            await tea.click([100, 200]);
          } catch (e) {
            clickCode = (e as { code?: string }).code ?? "";
          }
          inspect({ clickCode });
        `,
      });
      expect(rotRes.isError, textOf(rotRes)).toBe(false);
      expect(textOf(rotRes)).toContain("clickCode: 'screen_geometry_changed'");
      expect(harness.treeCalls).toBe(0);
      const swipeCall = harness.performs.find((p) => p.op === "swipe");
      // x = 2400 * 0.6 = 1440 (proves live 2400x1080 was used, NOT stale 1080x2400 where x would be 648)
      expect(swipeCall?.body.x1).toBe(1440);
      const clickCall = harness.performs.find((p) => p.op === "click_screen");
      expect(clickCall?.body.expected_width).toBe(1080);
      expect(clickCall?.body.expected_height).toBe(2400);
      // Catching screen_geometry_changed cleared session.geometry
      expect(session.geometry).toBeNull();

      // 2. swipe({ within: ref }) resolves live bounds via POST /resolve_target
      harness.performs.length = 0;
      resolveTargetBodies.length = 0;
      const withinRes = await tools.get("tea_run_code")!({
        description: "Verify swipe within ref uses resolve_target",
        code: `await tea.swipe({ direction: "up", within: "@feed01" });`,
      });
      expect(withinRes.isError, textOf(withinRes)).toBe(false);
      expect(resolveTargetBodies).toEqual([{ ref: "@feed01" }]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("decouples finalizeRun crash/watchdog diagnostics from /state on script timeout", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-finalize-decouple-"));
    const harness = createMockHarness();
    let uiSignalsCalls = 0;
    let nextTreeMode: "ok" | "helper_408" = "ok";
    let crashDelayMs = 0;
    const pendingCrashes: CrashReport[] = [];
    const pendingWatchdogs: Array<{
      timestampMs: number;
      app: string;
      pid: number | null;
      terminationCode: string;
      reason: string;
      stack: string[];
    }> = [];

    const origTree = harness.provider.tree.bind(harness.provider);
    const customProvider: DeviceProvider = {
      ...harness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      tree: async (c, sys) => {
        if (nextTreeMode === "helper_408") {
          nextTreeMode = "ok";
          throw DeviceError.timeout("Target app did not respond within 4.0s (kAXErrorIPCTimeout).");
        }
        return origTree(c, sys);
      },
      uiSignals: async () => {
        uiSignalsCalls += 1;
        return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
      },
      pollCrashes: async () => {
        if (crashDelayMs > 0) {
          await new Promise((r) => setTimeout(r, crashDelayMs));
        }
        const reports = pendingCrashes.splice(0);
        return { reports, maxEpochMs: reports.length > 0 ? reports[reports.length - 1]!.timestampMs : null };
      },
      pollSystemEvents: async (_c, _since, _tracked, _page, env) => {
        if (crashDelayMs > 0) {
          await new Promise((r) => setTimeout(r, crashDelayMs));
        }
        const watchdogs = pendingWatchdogs.splice(0);
        return {
          events: [],
          anrs: [],
          watchdogs,
          maxEpochMs: watchdogs.length > 0 ? watchdogs[watchdogs.length - 1]!.timestampMs : null,
          updatedEnv: env,
          discoveredPackages: [],
        };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => customProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify finalizeRun crash/watchdog preservation on script timeout",
        workspace_root: tmp,
      });

      // 1. Non-timeout run errors (e.g. Helper HTTP 408) still run live /state and commit crashes cleanly
      uiSignalsCalls = 0;
      nextTreeMode = "helper_408";
      pendingCrashes.push({
        timestampMs: Date.now(),
        app: "com.example.App",
        pid: 7001,
        summary: "EXC_BAD_ACCESS",
        stack: ["0 App 0x1"],
        preCrashLogs: [],
      });
      const helper408Res = await tools.get("tea_run_code")!({
        description: "Trigger helper 408 failure",
        code: `await tea.uiTree();`,
      });
      expect(helper408Res.isError).toBe(true);
      expect(uiSignalsCalls).toBe(1);
      expect(textOf(helper408Res)).toContain("EXC_BAD_ACCESS");

      // 2. Whole-script timeout skips remote /state and preserves slow crash + watchdog polling (>1500ms)
      uiSignalsCalls = 0;
      crashDelayMs = 1700;
      pendingCrashes.push({
        timestampMs: Date.now(),
        app: "com.example.App",
        pid: 7002,
        summary: "SIGABRT after script timeout",
        stack: ["0 App 0x2"],
        preCrashLogs: [],
      });
      pendingWatchdogs.push({
        timestampMs: Date.now(),
        app: "com.example.App",
        pid: 7002,
        terminationCode: "0x8badf00d",
        reason: "Watchdog scene-update hang",
        stack: ["0 SpringBoard 0x1"],
      });
      const scriptTimeoutRes = await tools.get("tea_run_code")!({
        description: "Script timeout preserves crash and watchdog reports",
        timeout_ms: 1000,
        code: `
          await tea.uiTree();
          await new Promise((r) => setTimeout(r, 5000));
        `,
      });
      expect(scriptTimeoutRes.isError).toBe(true);
      expect(uiSignalsCalls).toBe(0);
      expect(textOf(scriptTimeoutRes)).toContain("SIGABRT after script timeout");
      expect(textOf(scriptTimeoutRes)).toContain("Watchdog scene-update hang");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports cross-platform uiTree({ windows }) forwarding/validation on Android and iOS, and logs windows in trace and timeline", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-uitree-windows-"));
    const androidBase = createMockHarness();
    const androidTreeCalls: Array<{
      system?: boolean;
      opts?: { includeInvisible?: boolean; windows?: readonly string[] };
    }> = [];
    const androidProvider: DeviceProvider = {
      ...androidBase.provider,
      tree: async (_c, system, opts) => {
        androidTreeCalls.push({ system, opts });
        if (opts?.windows) {
          return {
            tree: [
              "[1268x2756 rotation=0]",
              "[window id=w205 type=app layer=22 bounds=[120,900][1148,1600] focused]",
              '- FrameLayout app-id="com.example.demo" [120,900][1148,1600]',
              '  - TextView text="退出房间" clickable [200,1100][600,1200]',
              "[window id=w101 type=app layer=1 bounds=[0,0][1268,2756] filtered]",
            ].join("\n"),
            page: "com.example.demo/.RoomActivity",
          };
        }
        return {
          tree: [
            "[1268x2756 rotation=0]",
            "[window id=w205 type=app layer=22 bounds=[120,900][1148,1600] focused]",
            '- FrameLayout app-id="com.example.demo" [120,900][1148,1600]',
            '  - TextView text="退出房间" clickable [200,1100][600,1200]',
            "[window id=w101 type=app layer=1 bounds=[0,0][1268,2756]]",
            '- FrameLayout app-id="com.example.demo" [0,0][1268,2756]',
            '  - TextView text="主界面" [40,200][400,260]',
          ].join("\n"),
          page: "com.example.demo/.RoomActivity",
        };
      },
    };
    const iosTreeCalls: Array<{ system?: boolean; opts?: { windows?: readonly string[] } }> = [];
    const iosBase = createMockHarness();
    const iosProvider: DeviceProvider = {
      ...iosBase.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      tree: async (_c, system, opts) => {
        iosTreeCalls.push({ system, opts });
        if (opts?.windows) {
          return {
            tree: [
              "[1206x2622 rotation=0]",
              "[window id=w37384442 type=app layer=3 bounds=[0,0][1206,2622] focused]",
              '- @e1 Window app-id="com.example.demo" [0,0][1206,2622]',
              '  - @e2 Button text="Gift" [900,2300][1050,2450]',
              "[window id=w3534077207 type=app layer=1 bounds=[0,0][1206,2622] filtered]",
            ].join("\n"),
            page: "com.example.demo",
          };
        }
        return {
          tree: [
            "[1206x2622 rotation=0]",
            "[window id=w37384442 type=app layer=3 bounds=[0,0][1206,2622] focused]",
            '- @e1 Window app-id="com.example.demo" [0,0][1206,2622]',
            '  - @e2 Button text="Gift" [900,2300][1050,2450]',
            "[window id=w3534077207 type=app layer=1 bounds=[0,0][1206,2622]]",
            '- @e3 Window app-id="com.example.demo" [0,0][1206,2622]',
            '  - @e4 StaticText text="Background Feed" [40,200][400,260]',
          ].join("\n"),
          page: "com.example.demo",
        };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidProvider : iosProvider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Android validates `windows`, forwards trimmed/deduped IDs, and parses id/filtered in sandbox
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android uiTree windows filtering and validation",
        workspace_root: tmp,
      });
      const androidRes = await tools.get("tea_run_code")!({
        description: "Verify Android uiTree windows validation, forwarding, and hydration",
        code: `
          const cap = async (fn: () => Promise<unknown>) => {
            try { await fn(); return { code: "NO_ERR", msg: "" }; }
            catch (e) { const err = e as Error & { code?: string }; return { code: err.code ?? "", msg: err.message }; }
          };
          const errs = {
            withEmpty: await cap(() => (tea.uiTree as any)({ windows: [] })),
            withNull: await cap(() => (tea.uiTree as any)({ windows: null })),
            badInv: await cap(() => (tea.uiTree as any)({ includeInvisible: "yes" })),
            unknownKey: await cap(() => (tea.uiTree as any)({ bogus: true })),
          };
          const fullSnap = await tea.uiTree({ includeInvisible: true });
          const filteredSnap = await tea.uiTree({ windows: [" w205 ", "w205"] });
          const defaultSnap = await tea.uiTree({ includeInvisible: false });
          inspect(JSON.stringify({
            errs,
            fullWins: fullSnap.windows.map((w) => ({ id: w.id, filtered: w.filtered, roots: w.roots.length })),
            filteredWins: filteredSnap.windows.map((w) => ({ id: w.id, filtered: w.filtered, roots: w.roots.length })),
            hasDefaultTree: defaultSnap.tree.length > 0,
          }));
        `,
      });
      expect(androidRes.isError, textOf(androidRes)).toBe(false);
      const androidOut = textOf(androidRes);
      const androidJson = JSON.parse(/inspect\s+(\{.*\})/.exec(androidOut)![1]!) as {
        errs: Record<string, { code: string; msg: string }>;
        fullWins: Array<{ id?: string; filtered: boolean; roots: number }>;
        filteredWins: Array<{ id?: string; filtered: boolean; roots: number }>;
        hasDefaultTree: boolean;
      };
      expect(androidJson.errs.withEmpty!.code).toBe("invalid_argument");
      expect(androidJson.errs.withNull!.code).toBe("invalid_argument");
      expect(androidJson.errs.badInv!.code).toBe("invalid_argument");
      expect(androidJson.errs.unknownKey!.code).toBe("invalid_argument");
      expect(androidJson.errs.unknownKey!.msg).toContain("Unrecognized option(s): bogus");
      expect(androidJson.fullWins).toEqual([
        { id: "w205", filtered: false, roots: 1 },
        { id: "w101", filtered: false, roots: 1 },
      ]);
      expect(androidJson.filteredWins).toEqual([
        { id: "w205", filtered: false, roots: 1 },
        { id: "w101", filtered: true, roots: 0 },
      ]);
      expect(androidJson.hasDefaultTree).toBe(true);
      expect(androidOut).toContain("includeInvisible=true");
      expect(androidOut).toContain("windows=w205");
      expect(androidTreeCalls).toEqual([
        { system: false, opts: { includeInvisible: true } },
        { system: false, opts: { windows: ["w205"] } },
        { system: false, opts: undefined },
      ]);

      // 2. iOS supports uiTree({ windows }), trims/dedupes IDs, validates bad inputs, and parses filtered windows in sandbox
      const preIos = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS uiTree windows filtering and validation",
        workspace_root: tmp,
      });
      expect(preIos.isError).toBeFalsy();
      const { traceFile } = extractPreflightPaths(preIos);

      const iosRes = await tools.get("tea_run_code")!({
        description: "Verify iOS uiTree windows forwarding, sandbox parseTree, and validation",
        code: `
          const cap = async (fn: () => Promise<unknown>) => {
            try { await fn(); return "NO_ERR"; }
            catch (e) { return (e as { code?: string }).code ?? "ERR"; }
          };
          const errs = {
            emptyArr: await cap(() => tea.uiTree({ windows: [] } as any)),
            emptyStr: await cap(() => tea.uiTree({ windows: [""] } as any)),
            blankStr: await cap(() => tea.uiTree({ windows: ["   "] } as any)),
            commaInId: await cap(() => tea.uiTree({ windows: ["w1,w2"] } as any)),
            spaceInId: await cap(() => tea.uiTree({ windows: ["w1 w2"] } as any)),
            numInArr: await cap(() => tea.uiTree({ windows: [123] } as any)),
            notArr: await cap(() => tea.uiTree({ windows: "w37384442" } as any)),
            nullWin: await cap(() => tea.uiTree({ windows: null } as any)),
            badSys: await cap(() => tea.uiTree({ includeSystemUi: "yes" } as any)),
            badInv: await cap(() => tea.uiTree({ includeInvisible: "yes" } as any)),
            unknownKey: await cap(() => tea.uiTree({ foo: 1 } as any)),
          };

          const fullSnap = await tea.uiTree();
          const filteredSnap = await tea.uiTree({
            includeSystemUi: true,
            includeInvisible: true,
            windows: [" w37384442 ", "w12345", "w37384442"],
          });
          inspect({
            errs,
            fullWinIds: fullSnap.windows.map((w) => ({ id: w.id, filtered: w.filtered, roots: w.roots.length })),
            filteredWinIds: filteredSnap.windows.map((w) => ({ id: w.id, filtered: w.filtered, roots: w.roots.length })),
          });
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      const iosOut = textOf(iosRes);
      for (const k of [
        "emptyArr",
        "emptyStr",
        "blankStr",
        "commaInId",
        "spaceInId",
        "numInArr",
        "notArr",
        "nullWin",
        "badSys",
        "badInv",
        "unknownKey",
      ]) {
        expect(iosOut).toContain(`${k}: 'invalid_argument'`);
      }
      expect(iosOut).toContain("id: 'w37384442', filtered: false, roots: 1");
      expect(iosOut).toContain("id: 'w3534077207', filtered: true, roots: 0");
      expect(iosOut).toContain("includeInvisible=true, windows=w37384442,w12345");
      expect(iosTreeCalls).toEqual([
        { system: false, opts: undefined },
        { system: true, opts: { includeInvisible: true, windows: ["w37384442", "w12345"] } },
      ]);

      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const okUiTrees = traceRows.filter((r) => r.op === "uiTree" && r.ok === true);
      expect(okUiTrees).toHaveLength(2);
      expect(okUiTrees[0]!.args).toEqual({ includeSystemUi: false });
      expect(okUiTrees[1]!.args).toEqual({
        includeSystemUi: true,
        includeInvisible: true,
        windows: ["w37384442", "w12345"],
      });
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports isAccessibilityReady elapsedMs, remainingMs, and formatted detail across launch, fallback, ready=true, closeApp, and direct kernel scope", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-ready-timing-"));
    let readyFlag = false;
    const returnedApp: string | null = null;
    let rawDetail: string | undefined = "accessibility server is not ready yet.";
    const iosBase = createMockHarness();
    const iosProvider: DeviceProvider = {
      ...iosBase.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      launch: async (_c, appId) => appId,
      stop: async () => {},
      isAccessibilityReady: async (_c, targetAppId) => {
        if (readyFlag) {
          return { ready: true, app: targetAppId ?? returnedApp ?? "com.example.demo" };
        }
        return {
          ready: false,
          app: returnedApp,
          ...(rawDetail !== undefined ? { detail: rawDetail } : {}),
        };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify isAccessibilityReady elapsedMs/remainingMs/detail lifecycle",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();

      // 1. After openApp(appId): tracks elapsedMs since launch + remainingMs from run timeout_ms + collapses timeline with timing
      const launchRun = await tools.get("tea_run_code")!({
        description: "Open app and poll isAccessibilityReady twice while not ready",
        timeout_ms: 15_000,
        code: `
          await tea.openApp("com.example.demo");
          await new Promise((r) => setTimeout(r, 120));
          const p1 = await tea.isAccessibilityReady("com.example.demo");
          await new Promise((r) => setTimeout(r, 120));
          const p2 = await tea.isAccessibilityReady("com.example.demo");
          inspect(JSON.stringify({ p1, p2 }));
        `,
      });
      expect(launchRun.isError, textOf(launchRun)).toBe(false);
      const launchOut = textOf(launchRun);
      const launchJson = JSON.parse(/inspect\s+(\{.*\})/.exec(launchOut)![1]!) as {
        p1: { ready: boolean; app: string | null; elapsedMs: number; remainingMs: number; detail: string };
        p2: { ready: boolean; app: string | null; elapsedMs: number; remainingMs: number; detail: string };
      };
      expect(launchJson.p1.ready).toBe(false);
      expect(Number.isInteger(launchJson.p1.elapsedMs)).toBe(true);
      expect(launchJson.p1.elapsedMs).toBeGreaterThanOrEqual(100);
      expect(Number.isInteger(launchJson.p1.remainingMs)).toBe(true);
      expect(launchJson.p1.remainingMs).toBeGreaterThan(0);
      expect(launchJson.p1.remainingMs).toBeLessThanOrEqual(15_000);
      expect(launchJson.p1.detail).toMatch(
        /^Target app 'com\.example\.demo' is still not ready \(elapsed \d+\.\ds since launch, \d+\.\ds remaining before run timeout; accessibility server is not ready yet\)\.$/,
      );
      expect(launchJson.p2.elapsedMs).toBeGreaterThanOrEqual(launchJson.p1.elapsedMs + 80);
      expect(launchJson.p2.remainingMs).toBeLessThanOrEqual(launchJson.p1.remainingMs);
      expect(launchOut).toMatch(
        /isAccessibilityReady x2 ready=false \(\d+\.\ds\) \[elapsed \d+\.\ds, \d+\.\ds remaining\]/,
      );

      // 2. Fallback without openApp + foreground fallback when app is null
      const fallbackRun = await tools.get("tea_run_code")!({
        description: "Poll unlaunched app and anonymous foreground app",
        timeout_ms: 20_000,
        code: `
          const f1 = await tea.isAccessibilityReady("com.example.OtherApp");
          await new Promise((r) => setTimeout(r, 120));
          const f2 = await tea.isAccessibilityReady("com.example.OtherApp");
          const anon = await tea.isAccessibilityReady();
          inspect(JSON.stringify({ f1, f2, anon }));
        `,
      });
      expect(fallbackRun.isError, textOf(fallbackRun)).toBe(false);
      const fallbackJson = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(fallbackRun))![1]!) as {
        f1: { elapsedMs: number; remainingMs: number; detail: string };
        f2: { elapsedMs: number; remainingMs: number; detail: string };
        anon: { elapsedMs: number; remainingMs: number; detail: string };
      };
      expect(fallbackJson.f1.elapsedMs).toBeLessThan(50);
      expect(fallbackJson.f1.detail).toContain("Target app 'com.example.OtherApp' is still not ready (elapsed");
      expect(fallbackJson.f1.detail).toContain("since first check");
      expect(fallbackJson.f1.detail).toContain("remaining before run timeout");
      expect(fallbackJson.f2.elapsedMs).toBeGreaterThanOrEqual(100);
      expect(fallbackJson.f2.detail).toContain("since first check");
      expect(fallbackJson.anon.detail).toMatch(
        /^Foreground app is still not ready \(elapsed \d+\.\ds since first check, \d+\.\ds remaining before run timeout; accessibility server is not ready yet\)\.$/,
      );

      // 3. Cleared on ready=true (and ready=true omits elapsedMs/remainingMs); subsequent ready=false starts fresh
      readyFlag = true;
      const readyRes = await tools.get("tea_run_code")!({
        description: "Verify ready=true omits timing and clears tracker",
        code: `
          const r = await tea.isAccessibilityReady("com.example.demo");
          inspect(JSON.stringify(r));
        `,
      });
      expect(readyRes.isError, textOf(readyRes)).toBe(false);
      const readyObj = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(readyRes))![1]!) as Record<string, unknown>;
      expect(readyObj).toEqual({ ready: true, app: "com.example.demo" });

      readyFlag = false;
      const afterReadyRes = await tools.get("tea_run_code")!({
        description: "Verify post-ready false starts fresh probe timer",
        code: `
          const r = await tea.isAccessibilityReady("com.example.demo");
          inspect(JSON.stringify(r));
        `,
      });
      expect(afterReadyRes.isError, textOf(afterReadyRes)).toBe(false);
      const afterReadyObj = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(afterReadyRes))![1]!) as {
        elapsedMs: number;
        detail: string;
      };
      expect(afterReadyObj.elapsedMs).toBeLessThan(50);
      expect(afterReadyObj.detail).toContain("since first check");

      // 4. Cleared on closeApp(appId)
      const closeResetRes = await tools.get("tea_run_code")!({
        description: "Verify closeApp clears launch timestamp",
        code: `
          await tea.openApp("com.example.demo");
          await new Promise((r) => setTimeout(r, 120));
          const beforeClose = await tea.isAccessibilityReady("com.example.demo");
          await tea.closeApp("com.example.demo");
          const afterClose = await tea.isAccessibilityReady("com.example.demo");
          inspect(JSON.stringify({ beforeClose, afterClose }));
        `,
      });
      expect(closeResetRes.isError, textOf(closeResetRes)).toBe(false);
      const closeResetJson = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(closeResetRes))![1]!) as {
        beforeClose: { elapsedMs: number; detail: string };
        afterClose: { elapsedMs: number; detail: string };
      };
      expect(closeResetJson.beforeClose.elapsedMs).toBeGreaterThanOrEqual(100);
      expect(closeResetJson.beforeClose.detail).toContain("since launch");
      expect(closeResetJson.afterClose.elapsedMs).toBeLessThan(50);
      expect(closeResetJson.afterClose.detail).toContain("since first check");

      // 5. Direct kernel invocation without deadline omits remainingMs; past deadline clamps remainingMs to 0
      rawDetail = undefined;
      const noDeadlineRes = (await server.kernel.isAccessibilityReady(["com.example.DirectNoDeadline"])) as Record<
        string,
        unknown
      >;
      expect(noDeadlineRes.ready).toBe(false);
      expect(noDeadlineRes.elapsedMs).toBe(0);
      expect("remainingMs" in noDeadlineRes).toBe(false);
      expect(noDeadlineRes.detail).toBe(
        "Target app 'com.example.DirectNoDeadline' is still not ready (elapsed 0.0s since first check).",
      );

      const pastScope = server.kernel.beginRun(null, undefined, Date.now() - 5000);
      try {
        const clampedRes = (await server.kernel.isAccessibilityReady(["com.example.DirectNoDeadline"])) as Record<
          string,
          unknown
        >;
        expect(clampedRes.remainingMs).toBe(0);
        expect(String(clampedRes.detail)).toContain("0.0s remaining before run timeout");
      } finally {
        server.kernel.endRun(pastScope);
      }
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports element click offset, advises disabling includeInvisible on uiTree timeout, and keeps fallback timeline labels accurate", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-offset-and-hygiene-"));
    const androidHarness = createMockHarness();
    androidHarness.trees = [buttonTree("@sing01", "@talk01", "@zero01")];
    let failTreeWithTimeout = false;
    const androidProvider: DeviceProvider = {
      ...androidHarness.provider,
      tree: async (c, system, opts) => {
        if (failTreeWithTimeout) {
          throw DeviceError.timeout(
            opts?.includeInvisible
              ? "GET /tree?invisible=1 timed out after 10000ms."
              : "GET /tree timed out after 6000ms.",
          );
        }
        return androidHarness.provider.tree(c, system, opts);
      },
    };
    const iosBase = createMockHarness();
    iosBase.trees = [buttonTree("@7k2mpq", "@8m3nqr", "@9p4stv", "@sing02")];
    const iosPerformLog: Array<{ op: string; body: Record<string, unknown> }> = [];
    const iosProvider: DeviceProvider = {
      ...iosBase.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      perform: async (_c, op, body) => {
        iosPerformLog.push({ op, body });
        return JSON.stringify({ ok: true, detail: `${op} ok` });
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidProvider : iosProvider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Android: click offset validation + wire forwarding + zero offset omission + timeline label + fallback hygiene
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify click offset, uiTree timeout hint, and fallback timeline labels",
        workspace_root: tmp,
      });

      const offsetRes = await tools.get("tea_run_code")!({
        description: "Verify Android ref click offset and validation",
        code: `
          const cap = async (fn: () => Promise<unknown>) => {
            try { await fn(); return "NO_ERR"; }
            catch (e) { return (e as { code?: string }).code ?? "ERR"; }
          };
          const targets = await tea.uiTree();
          const errs = {
            badLen: await cap(() => targets.byRef("@sing01").click({ offset: [1] } as any)),
            badNan: await cap(() => targets.byRef("@sing01").click({ offset: [NaN, 0] } as any)),
            badType: await cap(() => targets.byRef("@sing01").click({ offset: "0,-70" } as any)),
            onCoordTuple: await cap(() => (tea.click as any)([100, 200], { offset: [0, -10] })),
          };
          await targets.byRef("@sing01").click({ offset: [0, -70] });
          await targets.byRef("@talk01").click({ durationMs: 700, offset: [12, -20] });
          await targets.byRef("@zero01").click({ offset: [0, 0] });
          inspect(JSON.stringify(errs));
        `,
      });
      expect(offsetRes.isError, textOf(offsetRes)).toBe(false);
      const offsetOut = textOf(offsetRes);
      expect(offsetOut).toContain('badLen":"invalid_argument"');
      expect(offsetOut).toContain('badNan":"invalid_argument"');
      expect(offsetOut).toContain('badType":"invalid_argument"');
      expect(offsetOut).toContain('onCoordTuple":"invalid_argument"');
      expect(offsetOut).toContain('click("@sing01", offset=[0,-70])');
      expect(offsetOut).toContain('click("@talk01", offset=[12,-20], durationMs=700)');
      expect(offsetOut).toContain('click("@zero01")');
      expect(offsetOut).not.toContain("offset=[0,0]");

      expect(androidHarness.performs).toEqual([
        {
          op: "click_element",
          body: {
            ref: "@sing01",
            timeout_ms: 0,
            offset_x: 0,
            offset_y: -70,
          },
        },
        {
          op: "click_element",
          body: {
            ref: "@talk01",
            timeout_ms: 0,
            duration_ms: 700,
            offset_x: 12,
            offset_y: -20,
          },
        },
        {
          op: "click_element",
          body: {
            ref: "@zero01",
            timeout_ms: 0,
          },
        },
      ]);

      // 2. Other methods failing validation must NOT bleed matchText into timeline fallback labels
      const hygieneRes = await tools.get("tea_run_code")!({
        description: "Verify fallback action labels ignore illegal matchText",
        code: `
          const swallow = async (fn: () => Promise<unknown>) => {
            try { await fn(); } catch {}
          };
          const nodeForHygiene = (await tea.uiTree()).find((n) => n.ref);
          await swallow(() => (nodeForHygiene!.typeText as any)("hello", { matchText: "leaked" }));
          await swallow(() =>
            (nodeForHygiene!.typeText as any)({ secretRef: "credentials.yaml#/demo/pw" }, { bad: 1 }),
          );
          await swallow(() => (tea.setClipboard as any)("", { matchText: "leaked" }));
          await swallow(() => (tea.openApp as any)("com.demo", { matchText: "leaked" }));
          await swallow(() => (tea.pressKey as any)("back", { count: 2, matchText: "leaked" }));
        `,
      });
      expect(hygieneRes.isError, textOf(hygieneRes)).toBe(false);
      const hygieneOut = textOf(hygieneRes);
      expect(hygieneOut).toMatch(/typeText\("@[0-9a-z]{6,8}", "hello"\)/);
      expect(hygieneOut).toMatch(/typeText\("@[0-9a-z]{6,8}", \[REDACTED\]\)/);
      expect(hygieneOut).not.toContain("credentials.yaml#/demo/pw");
      expect(hygieneOut).toContain('setClipboard("")');
      expect(hygieneOut).toContain("openApp(com.demo)");
      expect(hygieneOut).toContain("pressKey(back, count=2)");
      expect(hygieneOut).not.toContain('text="leaked"');

      // 3. uiTree timeout with includeInvisible=true suggests disabling includeInvisible
      failTreeWithTimeout = true;
      const timeoutRes = await tools.get("tea_run_code")!({
        description: "Verify uiTree timeout guidance for includeInvisible",
        code: `
          const cap = async (fn: () => Promise<unknown>) => {
            try { await fn(); return ""; }
            catch (e) { return (e as Error).message; }
          };
          const withInv = await cap(() => tea.uiTree({ includeInvisible: true }));
          const withoutInv = await cap(() => tea.uiTree());
          inspect(JSON.stringify({ withInv, withoutInv }));
        `,
      });
      expect(timeoutRes.isError, textOf(timeoutRes)).toBe(false);
      const timeoutJson = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(timeoutRes))![1]!) as {
        withInv: string;
        withoutInv: string;
      };
      expect(timeoutJson.withInv).toContain("without `includeInvisible: true`");
      expect(timeoutJson.withoutInv).not.toContain("includeInvisible");
      failTreeWithTimeout = false;

      // 4. iOS: ref clicks both forward offset_x / offset_y
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS ref click offset",
        workspace_root: tmp,
      });
      const iosOffsetRes = await tools.get("tea_run_code")!({
        description: "Verify iOS ref and long-press offset",
        code: `
          const targets = await tea.uiTree();
          await targets.byRef("@7k2mpq").click({ offset: [0, -45] });
          await targets.byRef("@8m3nqr").click({ durationMs: 700, offset: [8, 12] });
          await targets.byRef("@9p4stv").click({ offset: [0, 0] });
          await targets.byRef("@sing02").click({ offset: [-15, -30] });
        `,
      });
      expect(iosOffsetRes.isError, textOf(iosOffsetRes)).toBe(false);
      const iosOffsetOut = textOf(iosOffsetRes);
      expect(iosOffsetOut).toContain('click("@7k2mpq", offset=[0,-45])');
      expect(iosOffsetOut).toContain('click("@8m3nqr", offset=[8,12], durationMs=700)');
      expect(iosOffsetOut).toContain('click("@9p4stv")');
      expect(iosOffsetOut).toContain('click("@sing02", offset=[-15,-30])');
      expect(iosPerformLog).toEqual([
        { op: "click_element", body: { ref: "@7k2mpq", timeout_ms: 0, offset_x: 0, offset_y: -45 } },
        {
          op: "click_element",
          body: { ref: "@8m3nqr", timeout_ms: 0, duration_ms: 700, offset_x: 8, offset_y: 12 },
        },
        { op: "click_element", body: { ref: "@9p4stv", timeout_ms: 0 } },
        {
          op: "click_element",
          body: {
            ref: "@sing02",
            timeout_ms: 0,
            offset_x: -15,
            offset_y: -30,
          },
        },
      ]);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("emits a deduplicated multi-window reminder for heavy unfiltered multi-layer uiTree captures", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-mw-reminder-"));
    const makeWindowBlock = (
      id: string,
      layer: number,
      focused: boolean,
      nodeCount: number,
      filtered = false,
    ): string => {
      const header = `[window id=${id} type=app layer=${layer} bounds=[0,0][1206,2622]${focused ? " focused" : ""}${filtered ? " filtered" : ""}]`;
      if (filtered || nodeCount === 0) return header;
      const lines = [header, `d0 @a1b2c3 Window app-id="com.example.demo" [0,0][1206,2622]`];
      for (let i = 1; i < nodeCount; i += 1) {
        lines.push(`d1 @e${i + 1} StaticText text="item-${id}-${i}" [10,${10 + i * 10}][200,${20 + i * 10}]`);
      }
      return lines.join("\n");
    };

    // Unit check on extractExpandedWindows (ignores filtered placeholders and empty shells)
    const sampleMixed = [
      "[1206x2622 rotation=0]",
      makeWindowBlock("w300", 3, false, 0),
      makeWindowBlock("w200", 2, true, 3),
      makeWindowBlock("w100", 1, false, 3, true),
    ].join("\n");
    expect(extractExpandedWindows(sampleMixed)).toEqual([
      { id: "w200", focused: true, type: "app" },
    ]);

    let currentTree = [
      "[1206x2622 rotation=0]",
      makeWindowBlock("w200", 2, true, 5),
      makeWindowBlock("w100", 1, false, 5),
    ].join("\n");

    const iosBase = createMockHarness();
    const mockIos: DeviceProvider = {
      ...iosBase.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      tree: async (_conn, _includeSystem, opts) => {
        if (opts?.windows?.length) {
          return {
            tree: [
              "[1206x2622 rotation=0]",
              makeWindowBlock("w200", 2, true, 80),
              makeWindowBlock("w100", 1, false, 0, true),
            ].join("\n"),
            page: "com.example.demo",
          };
        }
        return { tree: currentTree, page: "com.example.demo" };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => mockIos),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify multi-window reminder behavior",
        workspace_root: tmp,
      });

      // 1. Small fast multi-window tree (<120 lines, <800ms) -> no reminder noise
      const smallRes = await tools.get("tea_run_code")!({
        description: "Small fast multi-window tree stays quiet",
        code: `await tea.uiTree();`,
      });
      expect(smallRes.isError, textOf(smallRes)).toBe(false);
      expect(textOf(smallRes)).not.toContain("Multiple expanded windows");

      // 2. Heavy multi-window unfiltered tree (>=120 lines) -> emits NO multi-window reminder
      currentTree = [
        "[1206x2622 rotation=0]",
        makeWindowBlock("w250", 3, false, 10),
        makeWindowBlock("w200", 2, true, 70),
        makeWindowBlock("w100", 1, false, 60),
      ].join("\n");
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      const heavyRes = await tools.get("tea_run_code")!({
        description: "Heavy unfiltered multi-window tree emits no multi-window reminder",
        code: `await tea.uiTree();`,
      });
      expect(heavyRes.isError, textOf(heavyRes)).toBe(false);
      expect(textOf(heavyRes)).not.toContain("Multiple expanded windows");
      expect(textOf(heavyRes)).not.toContain("<system-reminder>");

      // 3. Filtered uiTree({ windows }) stays quiet
      currentTree = [
        "[1206x2622 rotation=0]",
        makeWindowBlock("w300", 2, true, 80),
        makeWindowBlock("w100", 1, false, 60),
      ].join("\n");
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      const filteredRes = await tools.get("tea_run_code")!({
        description: "Filtered uiTree does not trigger multi-window reminder",
        code: `await tea.uiTree({ windows: ["w300"] });`,
      });
      expect(filteredRes.isError, textOf(filteredRes)).toBe(false);
      expect(textOf(filteredRes)).not.toContain("Multiple expanded windows");

      // 4. Focused blocking system alert + 2 app windows stays quiet (no primary window recommendation)
      currentTree = [
        "[1206x2622 rotation=0]",
        "[window id=w9001 type=system layer=100 bounds=[120,900][1059,1500] focused]\nd0 @e1 Alert [120,900][1059,1500]",
        makeWindowBlock("w400", 2, true, 80),
        makeWindowBlock("w401", 1, false, 60),
      ].join("\n");
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      const twoAppsPlusAlertRes = await tools.get("tea_run_code")!({
        description: "Two app windows plus focused system alert emits no reminder",
        code: `await tea.uiTree();`,
      });
      expect(twoAppsPlusAlertRes.isError, textOf(twoAppsPlusAlertRes)).toBe(false);
      expect(textOf(twoAppsPlusAlertRes)).not.toContain("Multiple expanded windows");
      expect(textOf(twoAppsPlusAlertRes)).not.toContain("<system-reminder>");

      await server.repl.reset();
      await tools.get("landing")!({});
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify scroll/swipe duration bounds",
        workspace_root: tmp,
      });

      // 8. Validate scroll/swipe duration bounds (50..2000 vs 50..1000), iOS ref invalid offset, and scroll resetting uiTree throttle
      const boundsRes = await tools.get("tea_run_code")!({
        description: "Verify scroll/swipe duration bounds and invalid iOS ref offset",
        code: `
          const errOf = async (fn: () => Promise<unknown>) => {
            try { await fn(); return "ok"; } catch (e) { return (e as Error).message; }
          };
          const scrollTooShort = await errOf(() => tea.scroll({ direction: "up", durationMs: 49 }));
          const scrollMaxOk = await errOf(() => tea.scroll({ direction: "up", durationMs: 2000 }));
          const scrollTooLong = await errOf(() => tea.scroll({ direction: "up", durationMs: 2001 }));
          const swipeTooShort = await errOf(() => tea.swipe({ direction: "left", durationMs: 49 }));
          const swipeMaxOk = await errOf(() => tea.swipe({ direction: "left", durationMs: 1000 }));
          const swipeTooLong = await errOf(() => tea.swipe({ direction: "left", durationMs: 1001 }));
          const target = (await tea.uiTree()).byRef("@a1b2c3");
          const refBadOffset = await errOf(() => target.click({ offset: [Infinity, 0] }));
          inspect(JSON.stringify({ scrollTooShort, scrollMaxOk, scrollTooLong, swipeTooShort, swipeMaxOk, swipeTooLong, refBadOffset }));
        `,
      });
      expect(boundsRes.isError, textOf(boundsRes)).toBe(false);
      const bJson = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(boundsRes))![1]!) as Record<string, string>;
      expect(bJson.scrollTooShort).toMatch(/durationMs.*50/);
      expect(bJson.scrollMaxOk).toBe("ok");
      expect(bJson.scrollTooLong).toMatch(/durationMs.*2000/);
      expect(bJson.swipeTooShort).toMatch(/durationMs.*50/);
      expect(bJson.swipeMaxOk).toBe("ok");
      expect(bJson.swipeTooLong).toMatch(/durationMs.*1000/);
      expect(bJson.refBadOffset).toContain("offset");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses one display size per percent drag and refreshes it on the next drag", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-drag-geometry-"));
    const harness = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => harness.provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify per-drag display size",
        workspace_root: tmp,
      });
      const metrics = vi.fn()
        .mockResolvedValueOnce({ width: 1206, height: 2622 })
        .mockResolvedValue({ width: 2622, height: 1206 });
      harness.provider.displayMetrics = metrics;
      const result = await tools.get("tea_run_code")!({
        description: "Drag across a rotation, then mix coordinates and elements",
        code: `
          await tea.drag([24, 31], [72, 68], { unit: "percent" });
          await tea.drag([24, 31], [72, 68], { unit: "percent" });
          await tea.drag("@7k2mpq", [72, 68], { unit: "percent" });
          await tea.drag([24, 31], "@dest01", { unit: "percent" });
          await tea.drag([10, 20], [30, 40]);
          await tea.drag("@7k2mpq", "@9p4stv", { unit: "percent" });
        `,
      });
      expect(result.isError, textOf(result)).toBe(false);
      const swipes = harness.performs.filter((p) => p.op === "swipe").map((p) => p.body);
      expect(swipes).toHaveLength(6);
      expect(swipes[0]).toMatchObject({ x1: 289, y1: 813, x2: 868, y2: 1783 });
      expect(swipes[1]).toMatchObject({ x1: 629, y1: 374, x2: 1888, y2: 820 });
      expect(swipes[2]).toMatchObject({ x1: 170, y1: 450, x2: 1888, y2: 820 });
      expect(swipes[3]).toMatchObject({ x1: 629, y1: 374, x2: 170, y2: 450 });
      expect(swipes[4]).toMatchObject({ x1: 10, y1: 20, x2: 30, y2: 40 });
      expect(metrics).toHaveBeenCalledTimes(4);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports tea.drag (3-segment coords/refs), abortable tea.sleep, pure snap.diff(base) with legacy diff: true rejected, and live getCapabilities().helperReachable", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-v014-features-"));
    const harness = createMockHarness();
    let reachable = true;
    const basePerform = harness.provider.perform.bind(harness.provider);
    harness.provider.isHelperReachable = async () => reachable;
    harness.provider.perform = async (c, op, body) => {
      if (op === "resolve_target") {
        await basePerform(c, op, body);
        if (body.ref === "@7k2mpq") {
          return JSON.stringify({ ok: true, bounds: { left: 100, top: 300, right: 200, bottom: 400 } });
        }
        return JSON.stringify({ ok: true, bounds: { left: 100, top: 700, right: 200, bottom: 800 } });
      }
      return basePerform(c, op, body);
    };
    const tree1 = [
      "[1080x2400 rotation=0]",
      "[window id=w1 type=app layer=1 bounds=[0,0][1080,2400] focused]",
      'd0 @a1b2c3 FrameLayout [0,0][1080,2400]',
      'd1 @b2c3d4 TextView text="Header" [0,100][1080,200]',
      'd1 @c3d4e5 TextView text="Row 1" [0,200][1080,300]',
      'd1 @d4e5f6 TextView text="Row 2" [0,300][1080,400]',
      'd1 @e5f6g7 TextView text="Row 3" [0,400][1080,500]',
      'd1 @f6g7h8 TextView text="Count 1" [0,500][1080,600]',
    ].join("\n");
    const tree2 = tree1.replace('text="Count 1"', 'text="Count 2"');
    const tree3Different = [
      "[1080x2400 rotation=0]",
      "[window id=w1 type=app layer=1 bounds=[0,0][1080,2400] focused]",
      'd0 @x1y2z3 LinearLayout [0,0][1080,2400]',
      'd1 @y2z3a4 Button text="Completely New Screen A" [0,100][1080,200]',
      'd1 @z3a4b5 Button text="Completely New Screen B" [0,200][1080,300]',
      'd1 @w4v5u6 Button text="Completely New Screen C" [0,300][1080,400]',
    ].join("\n");
    harness.trees = [tree1, tree2, tree3Different, tree2];
    harness.treeIdx = 0;

    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Offline helperReachable === false
      const offCaps = await tools.get("tea_run_code")!({
        description: "Verify offline helperReachable is false",
        code: `const c = await tea.getCapabilities(); inspect({ active: c.activeSession, reachable: c.helperReachable, hasDrag: c.methods.includes("drag"), hasSleep: c.methods.includes("sleep") });`,
      });
      expect(offCaps.isError, textOf(offCaps)).toBe(false);
      expect(textOf(offCaps)).toContain("active: false, reachable: false, hasDrag: true, hasSleep: true");

      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify drag, sleep, uiTree diff, and helperReachable",
        workspace_root: tmp,
      });

      // 2. tea.drag with coords (percent), refs + offsets, and validation + live helperReachable true -> false
      const dragRes = await tools.get("tea_run_code")!({
        description: "Test tea.drag and live helperReachable",
        code: `
          const c1 = await tea.getCapabilities();
          await tea.drag([50, 25], [50, 75], { unit: "percent", holdStartMs: 600, durationMs: 500, holdEndMs: 200 });
          await tea.drag("@7k2mpq", "@9p4stv", { fromOffset: [10, -5], toOffset: [0, 20] });
          let badHoldCode = "";
          try { await tea.drag([10, 10], [20, 20], { holdStartMs: 9999 }); } catch (e) { badHoldCode = (e as { code?: string }).code ?? ""; }
          let badTargetCode = "";
          let badTargetMsg = "";
          try { await tea.drag({ matchText: "[", matchMode: "regex" }, [20, 20]); } catch (e) {
            badTargetCode = (e as { code?: string }).code ?? "";
            badTargetMsg = String((e as Error).message ?? e);
          }
          let badSelKeyMsg = "";
          try { await tea.drag({ matchText: "Save", typo: 1 } as never, [20, 20]); } catch (e) { badSelKeyMsg = String((e as { message?: string }).message ?? e); }
          let refusedVisionCode = "";
          let refusedVisionMsg = "";
          try {
            await tea.drag({ kind: "locate", present: false, reason: "missing" } as never, [20, 20]);
          } catch (e) {
            refusedVisionCode = (e as { code?: string }).code ?? "";
            refusedVisionMsg = String((e as Error).message ?? e);
          }
          let bogusKeyMsg = "";
          try { await tea.pressKey("bogus" as never); } catch (e) { bogusKeyMsg = String((e as Error).message ?? e); }
          let nanMsg = "";
          try { await tea.click([NaN, 10]); } catch (e) { nanMsg = String((e as Error).message ?? e); }
          let infMsg = "";
          try { await tea.click([Infinity, 10]); } catch (e) { infMsg = String((e as Error).message ?? e); }
          const slept = await tea.sleep(25);
          let badSleepCode = "";
          try { await tea.sleep(-1); } catch (e) { badSleepCode = (e as { code?: string }).code ?? ""; }
          inspect({ reachable1: c1.helperReachable, badHoldCode, badTargetCode, badTargetMsg, badSelKeyMsg, refusedVisionCode, refusedVisionMsg, bogusKeyMsg, nanMsg, infMsg, slept, badSleepCode });
        `,
      });
      expect(dragRes.isError, textOf(dragRes)).toBe(false);
      const dragOut = textOf(dragRes);
      expect(dragOut).toContain("reachable1: true");
      expect(dragOut).toContain("badHoldCode: 'invalid_argument'");
      expect(dragOut).toContain("badTargetCode: 'invalid_argument'");
      expect(dragOut).toContain("[invalid_argument] op=drag");
      expect(dragOut).toContain("drag: [0]");
      expect(dragOut).not.toContain("present: expected");
      expect(dragOut).toContain("refusedVisionCode: 'vision_target_not_found'");
      expect(dragOut).toContain("[vision_target_not_found] op=drag");
      expect(dragOut).toContain("Cannot drag visual target");
      expect(dragOut).toContain("Invalid key \"bogus\"");
      expect(dragOut).toContain("received NaN");
      expect(dragOut).toContain("received Infinity");
      expect(dragOut).not.toContain("received null");
      expect(dragOut).toContain("sleptMs: 25");
      expect(dragOut).toContain("badSleepCode: 'invalid_argument'");
      expect(dragOut).not.toContain("sleep(");

      const swipePerforms = harness.performs.filter((p) => p.op === "swipe");
      expect(swipePerforms).toHaveLength(2);
      expect(swipePerforms[0]?.body).toEqual({
        x1: 540,
        y1: 600,
        x2: 540,
        y2: 1800,
        duration: 500,
        hold_start_ms: 600,
        hold_end_ms: 200,
        hold_end: true,
      });
      // @7k2mpq center=(150,350) + [10,-5] = (160,345); @9p4stv center=(150,750) + [0,20] = (150,770)
      expect(swipePerforms[1]?.body).toEqual({
        x1: 160,
        y1: 345,
        x2: 150,
        y2: 770,
        duration: 450,
        hold_start_ms: 400,
        hold_end_ms: 150,
        hold_end: true,
      });

      // Flip helperReachable -> false
      reachable = false;
      const unreachableCaps = await tools.get("tea_run_code")!({
        description: "Verify helperReachable reflects live false",
        code: `const c = await tea.getCapabilities(); inspect({ reachable: c.helperReachable });`,
      });
      expect(unreachableCaps.isError, textOf(unreachableCaps)).toBe(false);
      expect(textOf(unreachableCaps)).toContain("reachable: false");
      reachable = true;

      // 3. Pure snap.diff(base) & uiTree({ diff: true }) rejected with invalid_argument
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      const diffRes = await tools.get("tea_run_code")!({
        description: "Verify pure snap.diff(base) and reject legacy diff option",
        code: `
          const s1 = await tea.uiTree();
          await s1.byRef("@c3d4e5").click(); // resets 500ms throttle
          const s2 = await tea.uiTree();
          await s2.byRef("@c3d4e5").click();
          const s3 = await tea.uiTree();
          let diffOptCode = null;
          try { await (tea.uiTree as unknown as (o: unknown) => Promise<unknown>)({ diff: true }); } catch (e: any) { diffOptCode = e?.code ?? e?.message; }
          inspect(JSON.stringify({
            enumKeys: Object.keys(s1).sort(),
            s2HasCount2: s2.tree.includes('Count 2'),
            d12: s2.diff(s1),
            d11: s1.diff(s1),
            d13Fallback: s3.diff(s1).startsWith("[diff fallback=diff_too_large]"),
            diffOptCode,
          }));
        `,
      });
      expect(diffRes.isError, textOf(diffRes)).toBe(false);
      const diffJson = JSON.parse(/inspect\s+(\{.*\})/.exec(textOf(diffRes))![1]!) as Record<string, unknown>;
      expect(diffJson.enumKeys).toEqual(["page", "savedPath", "tree"]);
      expect(diffJson.s2HasCount2).toBe(true);
      expect(String(diffJson.d12)).toContain("[diff +");
      expect(diffJson.d11).toBe("[diff unchanged]");
      expect(diffJson.d13Fallback).toBe(true);
      expect(String(diffJson.diffOptCode)).toMatch(/invalid_argument|diff/i);

      // 4. tea.sleep(5000) aborts promptly on run timeout_ms
      const t0 = Date.now();
      const abortSleep = await tools.get("tea_run_code")!({
        description: "Abort long tea.sleep via timeout_ms",
        timeout_ms: 250,
        code: `await tea.sleep(5000);`,
      });
      expect(abortSleep.isError).toBe(true);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("runs a row-scoped query with waitFor snapshot reuse without clicking a different row or an ambiguous control", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-row-query-"));
    const harness = createMockHarness();
    const server = new TeaServer({ sessions: new SessionManager(() => harness.provider) });
    const tools = createDirectToolHandlers(server);
    const list = [
      "[1080x2400 rotation=0]",
      "d0 @list00 List [0,0][1080,600]",
      "d1 @row001 Row [0,0][1080,200]",
      'd2 @text01 Text text="Alpha" [0,0][400,200]',
      'd2 @open01 Button text="Open" [500,0][700,200]',
      "d1 @row002 Row [0,200][1080,600]",
      'd2 @text02 Text text="Beta" [0,200][400,400]',
      'd2 @open02 Button text="Open" [500,200][700,400]',
    ].join("\n");
    const childRow = [
      "d2 @row003 Row [0,400][1080,600]",
      'd3 @text03 Text text="Gamma" [0,400][400,600]',
      'd3 @open03 Button text="Open" [500,400][700,600]',
    ].join("\n");
    const nested = [list, childRow].join("\n");
    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Check row-scoped query and waitFor snapshot reuse",
        workspace_root: tmp,
      });
      const code = `
const before = await tea.uiTree();
const title = "Beta";
const isRow = n => n.tag === "Row";
const titles = before.filter(n => n.text === title);
const row = titles.length === 1 ? titles[0].closest(isRow) : null;
const hits = row?.filter(n => n.tag === "Button" && n.text === "Open" && n.closest(isRow) === row) ?? [];
if (hits.length === 1 && hits[0].ref && !hits[0].disabled) {
  await hits[0].click();
  const { node, snapshot } = await tea.waitFor(s => {
    const matches = s.filter(n => n.text === title && n.closest(p => p.id === "detail"));
    return matches.length === 1 ? matches[0] : null;
  }, { timeoutMs: 3000, includeSnapshot: true });
  if (node) inspect(node.text, snapshot?.find({ matchText: "Continue" })?.text);
  else inspect("Timed out", snapshot?.diff(before));
} else inspect(titles.length, hits.map(n => [n.text, n.disabled, n.bounds?.center]));
`;
      const cases: Array<[string, string | null]> = [
        [nested.replace(/d2 @open02[^\n]*\n/, ""), null],
        [nested, "@open02"],
        [list.replace("Beta", "Gamma"), null],
        [list.replace("Alpha", "Beta"), null],
        [list.replace('@open02 Button text="Open"', '@open02 Button text="Open later"'), null],
        [list.replace('@open02 Button text="Open"', '@open02 Button text="Open" disabled'), null],
        [list.replace("@open02 ", ""), null],
        [`${list}\nd2 @open03 Button text="Open" [750,200][900,400]`, null],
        [list, "@open02"],
      ];
      const destination = [
        'd0 @pane01 Group id="detail" [0,0][1080,600]',
        'd1 @name01 Text text="Beta" [0,0][400,200]',
        'd1 @next01 Button text="Continue" [0,200][400,400]',
      ].join("\n");
      for (const [tree, expectedRef] of cases) {
        // First wait sample still shows only the original row. Then both titles coexist.
        harness.trees = [tree, tree, `${tree}\n${destination}`];
        harness.treeIdx = 0;
        const reads = harness.treeCalls;
        harness.performs.length = 0;
        const result = await tools.get("tea_run_code")!({ description: "Run row-scoped query", code });
        expect(result.isError, textOf(result)).toBe(false);
        expect(textOf(result)).toMatch(/^status: ok\b/);
        expect(harness.treeCalls - reads).toBe(expectedRef ? 3 : 1);
        if (expectedRef) expect(textOf(result)).toMatch(/inspect\s+Beta/);
        if (expectedRef) expect(textOf(result)).toMatch(/inspect\s+Beta Continue/);
        expect(harness.performs.map((p) => [p.op, p.body.ref]), tree).toEqual(
          expectedRef ? [["click_element", expectedRef]] : [],
        );
      }
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("hydrates diff uiTree snapshots with full-tree queries, separates queue_wait_ms in trace.jsonl, and avoids duplicate REPL-cleared reminders after timeout", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-hydration-bugs-"));
    const harness = createMockHarness();
    let treeSeq = 0;
    const baseTree = [
      "[1080x2400 rotation=0]",
      '[window id=w100 type=app layer=1 bounds=[0,0][1080,2400] focused]',
      'd0 @rt0001 FrameLayout [0,0][1080,2400]',
      'd1 @hd0002 TextView text="Header" id="hdr" [0,0][1080,120]',
      'd1 @bt0003 Button text="Save" id="btn_save" [40,200][300,320]',
      'd1 @i10005 TextView text="Row 1" [40,520][300,600]',
      'd1 @i20006 TextView text="Row 2" [40,620][300,700]',
      'd1 @i30007 TextView text="Row 3" [40,720][300,800]',
      'd1 @i40008 TextView text="Row 4" [40,820][300,900]',
      'd1 @i50009 TextView text="Row 5" [40,920][300,1000]',
      'd1 @st0004 TextView text="Count 1" id="cnt" [40,400][300,500]',
    ].join("\n");
    const updatedTree = [
      "[1080x2400 rotation=0]",
      '[window id=w100 type=app layer=1 bounds=[0,0][1080,2400] focused]',
      'd0 @rt0001 FrameLayout [0,0][1080,2400]',
      'd1 @hd0002 TextView text="Header" id="hdr" [0,0][1080,120]',
      'd1 @bt0003 Button text="Save" id="btn_save" [40,200][300,320]',
      'd1 @i10005 TextView text="Row 1" [40,520][300,600]',
      'd1 @i20006 TextView text="Row 2" [40,620][300,700]',
      'd1 @i30007 TextView text="Row 3" [40,720][300,800]',
      'd1 @i40008 TextView text="Row 4" [40,820][300,900]',
      'd1 @i50009 TextView text="Row 5" [40,920][300,1000]',
      'd1 @st0004 TextView text="Count 2" id="cnt" [40,400][300,500]',
    ].join("\n");
    harness.provider.tree = async () => {
      treeSeq += 1;
      return { tree: treeSeq === 1 ? baseTree : updatedTree, page: "com.demo/.MainActivity" };
    };
    harness.provider.waitTransient = async () => {
      await new Promise((r) => setTimeout(r, 250));
      return { matched: false, timedOut: true, elapsedMs: 250 };
    };
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify diff hydration, queue_wait_ms, and single cleared reminder",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const { traceFile } = extractPreflightPaths(pre);

      // 1. Pure snap.diff(first) keeps next.tree always full while emitting compact delta on demand
      const diffRes = await tools.get("tea_run_code")!({
        description: "Verify full-tree hydration and snap.diff(first) without bloating inspect",
        code: `
          const first = await tea.uiTree();
          await tea.click([100, 250]);
          const next = await tea.uiTree();
          const delta = next.diff(first);
          const unchangedHeader = next.find({ matchText: "header", matchMode: "exact" });
          const saveByRef = next.byRef("@bt0003");
          const updatedCount = next.filter({ matchId: "cnt" });
          const container = saveByRef.closest({ matchType: "FrameLayout", matchMode: "exact" });
          let invalidClosest = false;
          try { saveByRef.closest({}); } catch (e) { invalidClosest = e instanceof TypeError; }
          inspect(next);
          inspect(JSON.stringify({
            treeHasHeader: next.tree.includes("Header"),
            treeHasCount2: next.tree.includes("Count 2"),
            deltaHasHeader: delta.includes("Header"),
            deltaHasCount2: delta.includes("Count 2"),
            foundHeaderRef: unchangedHeader?.ref ?? null,
            saveText: saveByRef?.text ?? null,
            closestSelf: saveByRef.closest(n => n === saveByRef) === saveByRef,
            closestGroup: container === next.roots[0] && container.find({ matchId: "hdr" }) === unchangedHeader,
            closestMiss: saveByRef.closest({ matchId: "hdr" }) === null,
            nodeOnly: !("closest" in next) && !("closest" in next.windows[0]),
            invalidClosest,
            countText: updatedCount[0]?.text ?? null,
            hasGlobalParseTree: typeof (globalThis as { parseTree?: unknown }).parseTree !== "undefined",
            hasTeaFindElements: typeof (tea as unknown as { findElements?: unknown }).findElements !== "undefined",
          }));
        `,
      });
      expect(diffRes.isError, textOf(diffRes)).toBe(false);
      const diffText = textOf(diffRes);
      expect(diffText).not.toContain("roots:");
      expect(diffText).not.toContain("windows:");
      const diffJson = JSON.parse(/\{"treeHasHeader":.*\}/.exec(diffText)![0]) as Record<string, unknown>;
      expect(diffJson).toEqual({
        treeHasHeader: true,
        treeHasCount2: true,
        deltaHasHeader: false,
        deltaHasCount2: true,
        foundHeaderRef: "@hd0002",
        saveText: "Save",
        closestSelf: true,
        closestGroup: true,
        closestMiss: true,
        nodeOnly: true,
        invalidClosest: true,
        countText: "Count 2",
        hasGlobalParseTree: false,
        hasTeaFindElements: false,
      });

      // 2. Overlapping queued waitTransient + click separates queue_wait_ms from duration_ms
      const queueRes = await tools.get("tea_run_code")!({
        description: "Verify queue_wait_ms separated from click duration_ms",
        code: `
          const p = tea.waitTransient({ matchText: "Never", timeoutMs: 250 });
          const c = tea.click([100, 250]);
          await Promise.all([p, c]);
        `,
      });
      expect(queueRes.isError, textOf(queueRes)).toBe(false);
      const rows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const clickRow = [...rows].reverse().find((r) => r.op === "click" && r.ok === true)!;
      expect(Number(clickRow.queue_wait_ms)).toBeGreaterThanOrEqual(150);
      expect(Number(clickRow.duration_ms)).toBeLessThan(150);

      // 3. Timeout emits cleared reminder ONCE on timeout run, NOT duplicated on next run
      const timeoutRes = await tools.get("tea_run_code")!({
        description: "Trigger timeout to verify single cleared reminder",
        timeout_ms: 200,
        code: `await tea.sleep(5000);`,
      });
      expect(timeoutRes.isError).toBe(true);
      expect(textOf(timeoutRes)).toContain("REPL runtime state was cleared");

      const afterTimeoutRes = await tools.get("tea_run_code")!({
        description: "Verify no duplicate cleared reminder after timeout",
        code: `inspect("post-timeout-ok");`,
      });
      expect(afterTimeoutRes.isError, textOf(afterTimeoutRes)).toBe(false);
      expect(textOf(afterTimeoutRes)).toContain("post-timeout-ok");
      expect(textOf(afterTimeoutRes)).not.toContain("REPL runtime state was cleared");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("resolves workspace SecretRef host-side for typeText and setClipboard with zero plaintext leakage and strict containment", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-secret-ref-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-secret-outside-"));
    const yamlSecret = "S3cr3t_Yaml_Pwd_#991";
    const jsonSecret = "Tok3n_Json_Val_#442";
    const escapedSecret = "Esc_Key_Secret_#773";
    const outsideSecret = "MUST_NEVER_BE_READ_OUTSIDE";

    fs.writeFileSync(
      path.join(tmp, "credentials.yaml"),
      [
        "示例應用:",
        "  accounts:",
        "    # comment line",
        "    測試帳號_主服:",
        `      password: "${yamlSecret}"`,
        "      pin: 804219",
        '      empty: ""',
        '  "slash/key~tilde":',
        `    val: "${escapedSecret}"`,
      ].join("\n"),
      "utf8",
    );
    fs.mkdirSync(path.join(tmp, "secrets"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "secrets", "qa.json"),
      JSON.stringify({ users: [{ token: jsonSecret }], nested: { obj: true } }),
      "utf8",
    );
    fs.writeFileSync(path.join(tmp, "notes.txt"), `raw: ${outsideSecret}`, "utf8");
    fs.writeFileSync(path.join(outsideDir, "leak.yaml"), `secret: "${outsideSecret}"\n`, "utf8");
    fs.symlinkSync(path.join(outsideDir, "leak.yaml"), path.join(tmp, "escape-link.yaml"));

    const androidHarness = createMockHarness();
    const iosHarness = createMockHarness();
    iosHarness.provider.capabilities = () => ({
      platform: "ios-simulator",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
      supportsElementRef: true,
    });
    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidHarness.provider : iosHarness.provider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify host-side SecretRef resolution and redaction",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const { traceFile, runDir } = extractPreflightPaths(pre);
      fs.writeFileSync(path.join(tmp, runDir, "leak.yaml"), `secret: "${outsideSecret}"\n`, "utf8");

      const okRes = await tools.get("tea_run_code")!({
        description: "Type and copy secrets via host-side SecretRef pointers",
        code: `
          const field = (await tea.uiTree()).find((n) => n.ref);
          await field.typeText({ secretRef: "credentials.yaml#/示例應用/accounts/測試帳號_主服/password" });
          await field.typeText({ secretRef: "credentials.yaml#/示例應用/accounts/測試帳號_主服/pin" }, { append: true });
          await field.typeText({ secretRef: "credentials.yaml#/示例應用/slash~1key~0tilde/val" });
          await tea.setClipboard({ secretRef: "secrets/qa.json#/users/0/token" });
          inspect("secret-ref-ok", field.ref);
        `,
      });
      expect(okRes.isError, textOf(okRes)).toBe(false);
      const okText = textOf(okRes);
      const androidFieldRef = /secret-ref-ok (@[0-9a-z]{6,8})/.exec(okText)![1]!;
      expect(okText).toContain(`typeText("${androidFieldRef}", [REDACTED])`);
      expect(okText).toContain("setClipboard([REDACTED])");
      expect(okText).toContain("secret-ref-ok");
      for (const secret of [yamlSecret, jsonSecret, escapedSecret, "804219"]) {
        expect(okText).not.toContain(secret);
      }

      // Mock device received exact resolved values
      const typedBodies = androidHarness.performs
        .filter((p) => p.op === "type_text")
        .map((p) => p.body);
      expect(typedBodies).toEqual([
        { ref: androidFieldRef, text: yamlSecret, append: false },
        { ref: androidFieldRef, text: "804219", append: true },
        { ref: androidFieldRef, text: escapedSecret, append: false },
      ]);
      expect(androidHarness.pasteCalls).toEqual([jsonSecret]);

      // Security & validation rejections never leak values
      const guardRes = await tools.get("tea_run_code")!({
        description: "Reject invalid, escaping, runs/, non-scalar, and empty SecretRefs",
        code: `
          const field = (await tea.uiTree()).find((n) => n.ref);
          const cases = [
            ["traversal", () => field.typeText({ secretRef: "../outside.yaml#/secret" })],
            ["abs", () => field.typeText({ secretRef: "/etc/passwd#/a" })],
            ["symlink", () => field.typeText({ secretRef: "escape-link.yaml#/secret" })],
            ["runs", () => field.typeText({ secretRef: ${JSON.stringify(`${runDir}/leak.yaml#/secret`)} })],
            ["ext", () => field.typeText({ secretRef: "notes.txt#/raw" })],
            ["missing", () => field.typeText({ secretRef: "credentials.yaml#/示例應用/accounts/missing/password" })],
            ["object", () => field.typeText({ secretRef: "secrets/qa.json#/nested" })],
            ["empty_clip", () => tea.setClipboard({ secretRef: "credentials.yaml#/示例應用/accounts/測試帳號_主服/empty" })],
          ];
          const results = {};
          for (const [name, fn] of cases) {
            try { await fn(); results[name] = "UNEXPECTED_OK"; }
            catch (e) { results[name] = e?.code ?? "no_code"; }
          }
          inspect(JSON.stringify(results));
        `,
      });
      expect(guardRes.isError, textOf(guardRes)).toBe(false);
      const guardText = textOf(guardRes);
      expect(guardText).not.toContain(outsideSecret);
      const guardResults = JSON.parse(/\{"traversal":.*\}/.exec(guardText)![0]) as Record<
        string,
        string
      >;
      expect(guardResults).toEqual({
        traversal: "invalid_argument",
        abs: "invalid_argument",
        symlink: "invalid_argument",
        runs: "invalid_argument",
        ext: "invalid_argument",
        missing: "invalid_argument",
        object: "invalid_argument",
        empty_clip: "invalid_argument",
      });

      // Full trace.jsonl must contain ZERO plaintext secrets while retaining secretRef pointers
      const traceRaw = fs.readFileSync(path.join(tmp, traceFile), "utf8");
      for (const secret of [yamlSecret, jsonSecret, escapedSecret, outsideSecret, "804219"]) {
        expect(traceRaw).not.toContain(secret);
      }
      expect(traceRaw).toContain('"redacted":true');
      expect(traceRaw).toContain("credentials.yaml#/示例應用/accounts/測試帳號_主服/password");

      // Symmetric iOS support (including rejecting empty resolved secretRef)
      const preIos = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS SecretRef support",
        workspace_root: tmp,
      });
      expect(preIos.isError).toBeFalsy();
      const { traceFile: iosTraceFile } = extractPreflightPaths(preIos);

      const iosRes = await tools.get("tea_run_code")!({
        description: "Verify iOS typeText and setClipboard with SecretRef",
        code: `
          await tea.typeText({ secretRef: "credentials.yaml#/示例應用/accounts/測試帳號_主服/password" });
          await tea.setClipboard({ secretRef: "secrets/qa.json#/users/0/token" });
          let emptyCode = "";
          try { await tea.typeText({ secretRef: "credentials.yaml#/示例應用/accounts/測試帳號_主服/empty" }); }
          catch (e) { emptyCode = e?.code ?? ""; }
          inspect({ emptyCode });
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      const iosText = textOf(iosRes);
      expect(iosText).toContain("typeText([REDACTED])");
      expect(iosText).toContain("setClipboard([REDACTED])");
      expect(iosText).toContain("emptyCode: 'invalid_argument'");
      expect(iosText).not.toContain(yamlSecret);
      expect(iosText).not.toContain(jsonSecret);
      expect(iosHarness.performs.filter((p) => p.op === "type_text").map((p) => p.body)).toEqual([
        { text: yamlSecret },
      ]);
      expect(iosHarness.pasteCalls).toEqual([jsonSecret]);
      const iosTraceRaw = fs.readFileSync(path.join(tmp, iosTraceFile), "utf8");
      expect(iosTraceRaw).not.toContain(yamlSecret);
      expect(iosTraceRaw).not.toContain(jsonSecret);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["android", "ios-simulator"] as const)(
    "waitFor treats false callback returns as non-match retries, inherits child appId, and rejects true/non-node returns (%s)",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-false-appid-"));
      const h = createMockHarness();
      let treeIndex = 0;
      const frames =
        platform === "android"
          ? [
              {
                page: "com.demo/.SettingsActivity",
                tree: [
                  "[1080x2400 rotation=0]",
                  'd0 @r00000 FrameLayout app-id="com.demo" [0,0][1080,2400]',
                  'd1 @l00000 TextView text="SigningOut" [100,100][500,200]',
                ].join("\n"),
              },
              {
                page: "com.demo/.LoginActivity",
                tree: [
                  "[1080x2400 rotation=0]",
                  'd0 @r00001 FrameLayout app-id="com.demo" [0,0][1080,2400]',
                  'd1 @b00001 Button text="SignIn" [100,200][500,320]',
                ].join("\n"),
              },
            ]
          : [
              {
                page: "com.demo.settings",
                tree: [
                  "[1179x2556 rotation=0]",
                  "[window id=w1 type=app layer=1 bounds=[0,0][1179,2556] focused]",
                  'd0 @r00000 Application app-id="com.demo.settings" [0,0][1179,2556]',
                  'd1 @l00000 StaticText text="SigningOut" [100,100][500,200]',
                ].join("\n"),
              },
              {
                page: "com.demo.login",
                tree: [
                  "[1179x2556 rotation=0]",
                  "[window id=w1 type=app layer=1 bounds=[0,0][1179,2556] focused]",
                  'd0 @r00001 Application app-id="com.demo.login" [0,0][1179,2556]',
                  'd1 @b00001 Button text="SignIn" [100,200][500,320]',
                ].join("\n"),
              },
            ];
      const provider = {
        ...h.provider,
        platform,
        capabilities: () => ({
          ...h.provider.capabilities(),
          platform,
        }),
        async tree() {
          const idx = Math.min(treeIndex, frames.length - 1);
          treeIndex += 1;
          const frame = frames[idx]!;
          h.currentPage = frame.page;
          return platform === "android"
            ? { tree: frame.tree }
            : { tree: frame.tree, page: frame.page };
        },
        async page() {
          const idx = Math.min(Math.max(treeIndex - 1, 0), frames.length - 1);
          return frames[idx]!.page;
        },
      };
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({
          platform,
          workspace_root: tmp,
          goal: "Verify false retry in waitFor and inherited child appId",
        });
        server.kernel.uiTreeMinIntervalMs = 20;
        const guardExpr =
          platform === "android"
            ? 's.page?.endsWith("LoginActivity") && s.find(n => n.text === "SignIn" && n.appId === "com.demo")'
            : 's.app === "com.demo.login" && s.find(n => n.text === "SignIn" && n.appId === "com.demo.login")';
        const res = await tools.get("tea_run_code")!({
          description: "Test false retry and inherited appId in waitFor",
          code: `
            const hit = await tea.waitFor(s => ${guardExpr}, { timeoutMs: 2000, includeSnapshot: true });
            const timedOut = await tea.waitFor(() => false, { timeoutMs: 120, optional: true });
            const rejected = {};
            let trueMsg = "";
            for (const [k, fn] of [
              ["trueVal", () => true],
              ["zero", () => 0],
              ["emptyStr", () => ""],
              ["plainObj", () => ({})],
            ]) {
              try {
                await tea.waitFor(fn, { timeoutMs: 500 });
                rejected[k] = "accepted";
              } catch (err) {
                rejected[k] = err?.code ?? "unknown";
                if (k === "trueVal") trueMsg = String(err?.message ?? "");
              }
            }
            inspect({
              matchedRef: hit.node?.ref,
              matchedAppId: hit.node?.appId,
              timedOutIsNull: timedOut === null,
              rejected,
              trueMsg,
            });
          `,
        });
        expect(res.isError, textOf(res)).toBe(false);
        const out = textOf(res);
        expect(out).toContain("status: ok");
        expect(out).toContain("matchedRef: '@b00001'");
        expect(out).toContain(
          platform === "android" ? "matchedAppId: 'com.demo'" : "matchedAppId: 'com.demo.login'",
        );
        expect(out).toContain("timedOutIsNull: true");
        expect(out).toContain("trueVal: 'invalid_argument'");
        expect(out).toContain("waitFor callback returned boolean true");
        expect(out).toContain("!gone && target");
        expect(out).toContain("zero: 'invalid_argument'");
        expect(out).toContain("emptyStr: 'invalid_argument'");
        expect(out).toContain("plainObj: 'invalid_argument'");
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(["android", "ios-simulator"] as const)(
    "waitFor throws wait_timeout with non-enumerable last snapshot by default, clamps >10s with warning, and halts subsequent actions on %s",
    async (platform) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-wait-throw-"));
      const h = createMockHarness();
      h.trees = [
        '[400x800 rotation=0]\nd0 @btn001 Button text="Submit" [0,0][100,50]',
        '[400x800 rotation=0]\nd0 @btn002 Button text="StillWaiting" [0,0][100,50]',
      ];
      h.currentPage = platform === "android" ? "demo/.Login" : "com.demo.app";
      const provider: DeviceProvider = {
        ...h.provider,
        platform,
        async tree(...args) {
          const res = await h.provider.tree(...args);
          return platform === "android" ? res : { ...res, page: h.currentPage };
        },
      };
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({
          platform,
          workspace_root: tmp,
          goal: "Verify waitFor default wait_timeout and 10s clamp warning",
        });
        const session = server.sessions.requireActive();
        server.kernel.uiTreeMinIntervalMs = 20;

        // 1. Clamped >10s waitFor that matches quickly still warns and records requestedTimeoutMs
        const clampedMatch = await tools.get("tea_run_code")!({
          description: "Match with >10s timeoutMs and surface clamp warning",
          code: `
            const hit = await tea.waitFor(s => s.find({ matchText: "Submit" }), { timeoutMs: 15000 });
            inspect(hit.ref);
          `,
        });
        expect(clampedMatch.isError, textOf(clampedMatch)).toBe(false);
        expect(textOf(clampedMatch)).toContain("@btn001");
        expect(textOf(clampedMatch)).toContain(
          "[warning: waitFor timeoutMs=15000ms exceeded max 10000ms; clamped to 10000ms.]",
        );

        // 2. Catching wait_timeout exposes non-enumerable err.snapshot with savedPath and releases active wait for immediate reuse
        const caughtRes = await tools.get("tea_run_code")!({
          description: "Catch wait_timeout, verify err.snapshot, and start a follow-up waitFor inside catch",
          code: `
            let code = "", hasSaved = false, snapRef = null, enumKeys = [], retryRef = null;
            try {
              await tea.waitFor(() => null, { timeoutMs: 120 });
            } catch (e) {
              code = e.code;
              enumKeys = Object.keys(e);
              hasSaved = typeof e.snapshot?.savedPath === "string" && e.snapshot.savedPath.length > 0;
              snapRef = e.snapshot?.roots?.[0]?.ref ?? null;
              const retryHit = await tea.waitFor(s => s.find({ matchText: "StillWaiting" }), { timeoutMs: 300 });
              retryRef = retryHit.ref;
            }
            inspect({ code, hasSaved, snapRef, retryRef, hasEnumSnapshot: enumKeys.includes("snapshot") });
          `,
        });
        expect(caughtRes.isError, textOf(caughtRes)).toBe(false);
        expect(textOf(caughtRes)).toContain("code: 'wait_timeout'");
        expect(textOf(caughtRes)).toContain("hasSaved: true");
        expect(textOf(caughtRes)).toContain("snapRef: '@btn002'");
        expect(textOf(caughtRes)).toContain("retryRef: '@btn002'");
        expect(textOf(caughtRes)).toContain("hasEnumSnapshot: false");

        // 2b. Clamped >10s waitFor failing via selector error still surfaces [warning: ...] in timeline and trace
        const clampedErr = await tools.get("tea_run_code")!({
          description: "Surface clamp warning when >10s waitFor fails in selector",
          code: `
            try {
              await tea.waitFor(() => { throw new Error("selector boom"); }, { timeoutMs: 15000 });
            } catch (e) {
              inspect({ errMsg: (e as Error).message });
            }
          `,
        });
        expect(clampedErr.isError, textOf(clampedErr)).toBe(false);
        expect(textOf(clampedErr)).toContain("selector boom");
        expect(textOf(clampedErr)).toContain(
          "[warning: waitFor timeoutMs=15000ms exceeded max 10000ms; clamped to 10000ms.]",
        );

        // 2c. Clamped wait_timeout finish formats "(clamped from ...ms)" and records warning on !ok trace row
        const clampScope = server.kernel.beginRun(99);
        try {
          await server.kernel.invoke("waitFor", [
            { kind: "start", id: 99, deadlineMs: Date.now() + 500, timeoutMs: 10000, requestedTimeoutMs: 18000 },
          ]);
          const settled = (await server.kernel.invoke("waitFor", [
            { kind: "finish", id: 99, outcome: "timedOut", errorCode: "wait_timeout" },
          ])) as { savedPath: string | null; errorMessage?: string };
          expect(settled.errorMessage).toContain("waitFor timed out after 10000ms (clamped from 18000ms)");
          expect(settled.errorMessage).toContain("polls=1");
          expect(clampScope.calls[0]).toMatchObject({
            kind: "call",
            warning: "waitFor timeoutMs=18000ms exceeded max 10000ms; clamped to 10000ms.",
          });
        } finally {
          server.kernel.endRun(clampScope);
        }

        // 3. Unhandled wait_timeout halts subsequent actions and returns status: error with isError: false
        const halted = await tools.get("tea_run_code")!({
          description: "Abort script on unhandled wait_timeout without running trailing actions",
          code: `
            await tea.waitFor(() => null, { timeoutMs: 120 });
            await tea.click([50, 50]);
          `,
        });
        expect(halted.isError).toBe(false);
        expect(textOf(halted)).toMatch(/^status: error /);
        expect(textOf(halted)).toContain("[wait_timeout]");
        expect(textOf(halted)).toContain("savedPath=");
        expect(h.performs).toHaveLength(0);

        // 4. Verify trace.jsonl records clamp warning (both ok and !ok) + wait_timeout metadata cleanly
        await session.runDir.flush();
        const rows = fs
          .readFileSync(session.runDir.tracePath(), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((r) => r.op === "waitFor");
        expect(rows).toHaveLength(6);
        expect(rows[0]).toMatchObject({
          ok: true,
          args: { timeoutMs: 10000, requestedTimeoutMs: 15000 },
          warning: "waitFor timeoutMs=15000ms exceeded max 10000ms; clamped to 10000ms.",
          result: { matched: true, timedOut: false },
        });
        expect(rows[1]).toMatchObject({
          ok: false,
          error_code: "wait_timeout",
          tree: expect.stringMatching(/^trees\//),
          result: { matched: false, timedOut: true },
        });
        expect(rows[2]).toMatchObject({
          ok: true,
          result: { matched: true, timedOut: false },
        });
        expect(rows[3]).toMatchObject({
          ok: false,
          args: { timeoutMs: 10000, requestedTimeoutMs: 15000 },
          warning: "waitFor timeoutMs=15000ms exceeded max 10000ms; clamped to 10000ms.",
        });
        expect(rows[4]).toMatchObject({
          ok: false,
          error_code: "wait_timeout",
          args: { timeoutMs: 10000, requestedTimeoutMs: 18000 },
          warning: "waitFor timeoutMs=18000ms exceeded max 10000ms; clamped to 10000ms.",
          result: { matched: false, timedOut: true },
        });
        expect(rows[5]).toMatchObject({
          ok: false,
          error_code: "wait_timeout",
          tree: expect.stringMatching(/^trees\//),
          result: { matched: false, timedOut: true },
        });

        // 4b. Zero-frame default wait_timeout (polls=0) attaches non-enumerable snapshot=null and omits savedPath
        server.kernel.uiTreeMinIntervalMs = 500;
        const zeroFrame = await tools.get("tea_run_code")!({
          description: "Verify zero-frame default wait_timeout exposes snapshot=null and polls=0",
          code: `
            let code = "", msg = "", snapVal: unknown = "unset", enumKeys: string[] = [];
            try {
              await tea.waitFor(() => null, { timeoutMs: 30 });
            } catch (e: any) {
              code = e.code;
              msg = e.message;
              snapVal = e.snapshot;
              enumKeys = Object.keys(e);
            }
            inspect({ code, snapIsNull: snapVal === null, hasEnumSnapshot: enumKeys.includes("snapshot"), hasPolls0: msg.includes("polls=0"), hasSavedPath: msg.includes("savedPath=") });
          `,
        });
        expect(zeroFrame.isError, textOf(zeroFrame)).toBe(false);
        expect(textOf(zeroFrame)).toContain("code: 'wait_timeout'");
        expect(textOf(zeroFrame)).toContain("snapIsNull: true");
        expect(textOf(zeroFrame)).toContain("hasEnumSnapshot: false");
        expect(textOf(zeroFrame)).toContain("hasPolls0: true");
        expect(textOf(zeroFrame)).toContain("hasSavedPath: false");
        server.kernel.uiTreeMinIntervalMs = 20;

        // 5. Android waitForPage also clamps >10s with warning and throws wait_timeout by default
        if (platform === "android") {
          const pageClamp = await tools.get("tea_run_code")!({
            description: "Check waitForPage >10s clamp warning and default wait_timeout",
            code: `
              const matched = await tea.waitForPage(".Login", { timeoutMs: 25000 });
              let pageTimeoutCode = "", pageSnap = null;
              try {
                await tea.waitForPage(".Missing", { timeoutMs: 120 });
              } catch (e) {
                pageTimeoutCode = e.code;
                pageSnap = e.snapshot?.page ?? null;
              }
              inspect({ matchedPage: matched.page, pageTimeoutCode, pageSnap });
            `,
          });
          expect(pageClamp.isError, textOf(pageClamp)).toBe(false);
          expect(textOf(pageClamp)).toContain("matchedPage: 'demo/.Login'");
          expect(textOf(pageClamp)).toContain("pageTimeoutCode: 'wait_timeout'");
          expect(textOf(pageClamp)).toContain("pageSnap: 'demo/.Login'");
          expect(textOf(pageClamp)).toContain(
            "[warning: waitForPage timeoutMs=25000ms exceeded max 10000ms; clamped to 10000ms.]",
          );
        }
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
