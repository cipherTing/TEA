import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Client,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/client";
import { currentAbortSignal, runWithAbortSignal } from "../src/abort.js";
import { type AndroidConnection, AndroidProvider } from "../src/device/android.js";
import {
  type AnrReport,
  type Connection,
  type CrashReport,
  DeviceError,
  type DeviceProvider,
  type EnvBaseline,
  type PrepareResult,
  type UiSignals,
} from "../src/device/types.js";
import { SERVER_INSTRUCTIONS } from "../src/guidance.js";
import { createTeaMcpServer } from "../src/mcp.js";
import { RunDir } from "../src/run-dir.js";
import { TeaServer } from "../src/server.js";
import { Session, SessionManager } from "../src/session.js";
import { createDirectToolHandlers } from "./helpers/tea-tools.js";
import type { TimelineEvent } from "../src/timeline.js";

function createTestWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tea-cancel-test-"));
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for sentinel file: ${filePath}`);
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (val: T) => void;
} {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createAbortAwareProvider(opts?: {
  supportsElementRef?: boolean;
  onPrepare?: (signal: AbortSignal | undefined) => Promise<void>;
  onTree?: (signal: AbortSignal | undefined) => Promise<string>;
  onPerform?: (signal: AbortSignal | undefined) => Promise<string>;
}): DeviceProvider {
  const conn: Connection = { serial: "CANCEL-DEV", token: "tok" };
  return {
    platform: "android",
    capabilities: () => ({
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: opts?.supportsElementRef ?? false,
    }),
    async prepare(): Promise<PrepareResult> {
      const sig = currentAbortSignal();
      if (sig?.aborted) throw DeviceError.timeout("Preflight cancelled.");
      if (opts?.onPrepare) {
        await opts.onPrepare(sig);
      }
      if (sig?.aborted) throw DeviceError.timeout("Preflight cancelled.");
      return { connection: conn, warnings: [] };
    },
    async deviceEpochMs(): Promise<number> {
      return Date.now();
    },
    async page(): Promise<string | null> {
      return "com.demo/.MainActivity";
    },
    async tree(): Promise<{ tree: string }> {
      const sig = currentAbortSignal();
      if (sig?.aborted) throw DeviceError.timeout("Request /tree cancelled.");
      if (opts?.onTree) return { tree: await opts.onTree(sig) };
      return { tree: '[1080x2400 rotation=0]\n- TextView text="Ready" [0,0][100,100]' };
    },
    async perform(): Promise<string> {
      const sig = currentAbortSignal();
      if (sig?.aborted) throw DeviceError.timeout("Request cancelled.");
      if (opts?.onPerform) return opts.onPerform(sig);
      return "dispatched";
    },
    async shot() {
      return {
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        meta: { width: 1080, height: 2400, format: "png" },
      };
    },
    async launch(): Promise<string> {
      return "com.demo/.MainActivity";
    },
    async stop(): Promise<void> {},
    async openUrl(_c: Connection, url: string): Promise<string> {
      return url;
    },
    async setClipboard(_c: Connection, t: string): Promise<string> {
      return t;
    },
    async pressKey(_c: Connection, k: string): Promise<string> {
      return k;
    },
    async apps() {
      return [{ name: "Demo", appId: "com.demo" }];
    },
    async pollCrashes() {
      return { reports: [] as CrashReport[], maxEpochMs: null };
    },
    async pollSystemEvents(_c: Connection, _since: number, _tracked: Set<string>, _page: string | null, env: EnvBaseline) {
      return {
        events: [] as TimelineEvent[],
        anrs: [] as AnrReport[],
        maxEpochMs: null,
        updatedEnv: env,
        discoveredPackages: [],
      };
    },
    async waitTransient() {
      return { matched: false, timedOut: true, elapsedMs: 10 };
    },
    async uiSignals(): Promise<UiSignals> {
      return {
        nowEpochMs: Date.now(),
        keyboardVisible: false,
        events: [],
      };
    },
  };
}

function readTraceRows(traceAbsPath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(traceAbsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function textOf(res: unknown): string {
  const content =
    res && typeof res === "object" && "content" in res
      ? (res as { content?: unknown }).content
      : undefined;
  const blocks = (Array.isArray(content) ? content : []) as Array<{ type: string; text?: string }>;
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

function extractTraceRel(preflightRes: { content?: unknown }): string {
  const m = textOf(preflightRes).match(/^Trace log: (.+)$/m);
  if (!m?.[1]) throw new Error(`Trace log line not found in preflight output:\n${textOf(preflightRes)}`);
  return m[1].trim();
}

describe("end-to-end cancellation, queuing, and error formatting", () => {
  it("aborts in-flight AndroidProvider HTTP fetch promptly via AbortSignal", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const originalFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    const fetchEntered = createDeferred();

    vi.stubGlobal("fetch", (_input: string | URL | Request, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      fetchEntered.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    });

    try {
      const ac = new AbortController();
      const pending = runWithAbortSignal(ac.signal, () => provider.tree(conn));
      await fetchEntered.promise;
      const cancelAt = Date.now();
      ac.abort(new Error("user cancelled"));

      await expect(pending).rejects.toMatchObject({
        name: "TeaError",
        kind: "cancelled",
        code: "timeout",
      });
      expect(Date.now() - cancelAt).toBeLessThan(500);
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("kills hanging adb subprocesses immediately on AbortSignal in openUrl and adbScreencap", async () => {
    const tmp = createTestWorkspace();
    try {
      const sentinel1 = path.join(tmp, "adb1.started");
      const adbScript = path.join(tmp, "fake-adb.sh");
      fs.writeFileSync(
        adbScript,
        `#!/bin/sh\ntouch "$TEA_SENTINEL"\nsleep 30\n`,
        { mode: 0o755 },
      );
      const prevSentinel = process.env.TEA_SENTINEL;
      process.env.TEA_SENTINEL = sentinel1;
      const provider = new AndroidProvider(adbScript);
      const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 28 };

      try {
        const ac1 = new AbortController();
        const openUrlPromise = runWithAbortSignal(ac1.signal, () =>
          provider.openUrl(conn, "https://example.com"),
        );
        openUrlPromise.catch(() => {});
        await waitForFile(sentinel1);
        const t1 = Date.now();
        ac1.abort();
        await expect(openUrlPromise).rejects.toMatchObject({
          name: "TeaError",
          kind: "cancelled",
          code: "timeout",
        });
        expect(Date.now() - t1).toBeLessThan(1500);

        const sentinel2 = path.join(tmp, "adb2.started");
        process.env.TEA_SENTINEL = sentinel2;
        const ac2 = new AbortController();
        const shotPromise = runWithAbortSignal(ac2.signal, () =>
          provider.adbScreencap(conn.serial),
        );
        shotPromise.catch(() => {});
        await waitForFile(sentinel2);
        const t2 = Date.now();
        ac2.abort();
        await expect(shotPromise).rejects.toMatchObject({
          name: "TeaError",
          kind: "cancelled",
          code: "timeout",
        });
        expect(Date.now() - t2).toBeLessThan(1500);
      } finally {
        if (prevSentinel === undefined) delete process.env.TEA_SENTINEL;
        else process.env.TEA_SENTINEL = prevSentinel;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts preflight both before start and mid-prepare without leaving an active session", async () => {
    const tmp = createTestWorkspace();
    let prepareEntered = createDeferred();
    const provider = createAbortAwareProvider({
      onPrepare: (sig) => {
        prepareEntered.resolve();
        return new Promise<void>((_resolve, reject) => {
          sig?.addEventListener("abort", () => reject(DeviceError.timeout("Preflight cancelled.")), {
            once: true,
          });
        });
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const preAborted = new AbortController();
      preAborted.abort();
      const preRes = await tools.get("preflight")!(
        { platform: "android", goal: "Cancelled before start", workspace_root: tmp },
        preAborted.signal,
      );
      expect(preRes.isError).toBe(true);
      expect((preRes.content[0] as { text: string }).text).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();

      prepareEntered = createDeferred();
      const midAc = new AbortController();
      const midPromise = tools.get("preflight")!(
        { platform: "android", goal: "Cancelled mid-prepare", workspace_root: tmp },
        midAc.signal,
      );
      await prepareEntered.promise;
      const cancelAt = Date.now();
      midAc.abort();
      const midRes = await midPromise;
      expect(Date.now() - cancelAt).toBeLessThan(500);
      expect(midRes.isError).toBe(true);
      expect((midRes.content[0] as { text: string }).text).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels queued Session.serialize waiters immediately without dropping mutex ordering for subsequent callers", async () => {
    const tmp = createTestWorkspace();
    try {
      const provider = createAbortAwareProvider();
      const runDir = RunDir.create(tmp);
      const session = new Session({
        id: "s1",
        platform: "android",
        provider,
        connection: { serial: "SER1", token: "tok" },
        runDir,
        goal: "queue cancel",
        trackedPackages: new Set(),
        epochMs: Date.now(),
        warnings: [],
      });

      const order: string[] = [];
      const releaseFirst = createDeferred();
      const op1Started = createDeferred();
      void session.serialize(async () => {
        order.push("op1:start");
        op1Started.resolve();
        await releaseFirst.promise;
        order.push("op1:end");
        return "op1";
      });
      await op1Started.promise;

      const ac2 = new AbortController();
      let op2Ran = false;
      const op2Promise = session.serialize(async () => {
        op2Ran = true;
        order.push("op2");
        return "op2";
      }, ac2.signal);

      const op3Promise = session.serialize(async () => {
        order.push("op3");
        return "op3";
      });

      const cancelAt = Date.now();
      ac2.abort();
      await expect(op2Promise).rejects.toMatchObject({ kind: "cancelled", code: "timeout" });
      expect(Date.now() - cancelAt).toBeLessThan(100);
      expect(op2Ran).toBe(false);

      releaseFirst.resolve();
      await expect(op3Promise).resolves.toBe("op3");
      expect(op2Ran).toBe(false);
      expect(order).toEqual(["op1:start", "op1:end", "op3"]);
      await session.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels queued tea_run_code without killing the running worker, preserves REPL state, and keeps trace clean", async () => {
    const tmp = createTestWorkspace();
    const enteredTree = createDeferred();
    const releaseTree = createDeferred<string>();
    const provider = createAbortAwareProvider({
      onTree: async () => {
        enteredTree.resolve();
        return releaseTree.promise;
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Queued cancellation preserves active worker",
        workspace_root: tmp,
      });
      const traceAbs = path.join(tmp, extractTraceRel(pre));

      await tools.get("tea_run_code")!({
        description: "Bind persisted state",
        code: `const survived = "intact"; inspect(survived);`,
      });

      const acQueued = new AbortController();
      const slowRun = tools.get("tea_run_code")!({
        description: "Active run holding device",
        code: `await tea.uiTree(); inspect(survived);`,
      });
      await enteredTree.promise;

      const queuedStarted = Date.now();
      const queuedRun = tools.get("tea_run_code")!(
        {
          description: "Queued run to cancel",
          code: `const shouldNeverExist = 42; inspect(shouldNeverExist);`,
        },
        acQueued.signal,
      );

      acQueued.abort();
      const queuedRes = await queuedRun;
      expect(Date.now() - queuedStarted).toBeLessThan(150);
      expect(queuedRes.isError).toBe(true);
      expect((queuedRes.content[0] as { text: string }).text).toMatch(
        /^status: error \(\d+\.\ds\)\nerror: \[timeout\]/,
      );

      releaseTree.resolve('[1080x2400 rotation=0]\n- TextView text="OK" [0,0][100,100]');
      const slowRes = await slowRun;
      expect(slowRes.isError).toBe(false);
      expect(textOf(slowRes)).toContain("inspect               intact");

      const afterRes = await tools.get("tea_run_code")!({
        description: "Confirm queued code never ran and state is preserved",
        code: `inspect({ survived, qType: typeof shouldNeverExist });`,
      });
      expect(afterRes.isError).toBe(false);
      expect("structuredContent" in afterRes).toBe(false);
      const outStr = textOf(afterRes);
      expect(outStr).not.toContain("cleared");
      expect(outStr).toContain("survived: 'intact'");
      expect(outStr).toContain("qType: 'undefined'");

      const traceRows = readTraceRows(traceAbs);
      expect(
        traceRows.some((r) => r.description === "Queued run to cancel"),
      ).toBe(false);
    } finally {
      releaseTree.resolve('[1080x2400 rotation=0]');
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wraps waitFor without a session and keeps offline methods usable", async () => {
    const tmp = createTestWorkspace();
    const server = new TeaServer({ sessions: new SessionManager(() => createAbortAwareProvider()) });
    const tools = createDirectToolHandlers(server);
    try {
      const result = await tools.get("tea_run_code")!({
        description: "Check waiting without an active session",
        code: `
          try { await tea.waitFor(() => null, { timeoutMs: 1000 }); }
          catch (e) { inspect(e.code, e.message); }
          const caps = await tea.getCapabilities();
          inspect("offline", caps.activeSession, 'map' in tea);
        `,
      });
      const output = textOf(result);
      expect(result.isError, output).toBe(false);
      expect(output).toContain("offline false false");
      expect(output).toMatch(/session_missing \[session_missing\] op=waitFor \| detail: .+ \| next: .*preflight/);
      expect(output.match(/op=waitFor/g)).toHaveLength(1);
      const page = await tools.get("tea_run_code")!({
        description: "Check page wait error wrapping without a session",
        code: `
          try { await tea.waitForPage("Main", { timeoutMs: 600000 }); }
          catch (e) { inspect(e.code, e.message); }
        `,
      });
      expect(page.isError, textOf(page)).toBe(false);
      expect(textOf(page)).toMatch(/session_missing \[session_missing\] op=waitForPage \| detail: .+ \| next: .*preflight/);
      expect(textOf(page).match(/op=waitForPage/g)).toHaveLength(1);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wraps a cancelled waitFor before dispatch without adding a second error envelope", async () => {
    const server = new TeaServer();
    const scope = server.kernel.beginRun();
    try {
      scope.abort();
      await expect(server.kernel.invoke("waitFor", [
        { kind: "start", id: 1, deadlineMs: Date.now() + 1000, timeoutMs: 1000 },
      ])).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/^\[timeout\] op=waitFor \| detail: Run or session is no longer active\. \| next: .+/),
      });
      expect(scope.calls).toHaveLength(0);
    } finally {
      server.kernel.endRun(scope);
      await server.dispose();
    }
  });

  it("does not rewrap formatted or unrelated errors from the waitFor queue", async () => {
    const tmp = createTestWorkspace();
    const server = new TeaServer({ sessions: new SessionManager(() => createAbortAwareProvider()) });
    try {
      await createDirectToolHandlers(server).get("preflight")!({
        platform: "android", workspace_root: tmp, goal: "Check queue error identity",
      });
      const session = server.sessions.requireActive();
      const beforeRead = vi.spyOn(session.treeReads, "beforeRead");
      const errors = [
        DeviceError.timeout("[timeout] op=waitFor | detail: deadline | next: retry"),
        new Error("queue failure"),
      ];
      for (const [index, error] of errors.entries()) {
        beforeRead.mockRejectedValueOnce(error);
        await expect(server.kernel.invoke("waitFor", [
          { kind: "start", id: index + 1, deadlineMs: Date.now() + 3000, timeoutMs: 3000 },
        ])).rejects.toBe(error);
        expect(session.treeReads.active).toBeNull();
      }
      await session.runDir.flush();
      const rows = readTraceRows(session.runDir.tracePath()).filter(r => r.op === "waitFor");
      expect(rows.map(row => row.error_msg)).toEqual(errors.map(error => error.message));
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(["endRun", "close"] as const)("cancels a pending waitForPage on %s and records one error", async action => {
    const tmp = createTestWorkspace();
    const provider = createAbortAwareProvider();
    const server = new TeaServer({ sessions: new SessionManager(() => provider) });
    const entered = createDeferred();
    try {
      await createDirectToolHandlers(server).get("preflight")!({
        platform: "android", workspace_root: tmp, goal: "Stop during a page query",
      });
      const session = server.sessions.requireActive();
      const scope = server.kernel.beginRun(1);
      const cancelled = vi.fn();
      provider.page = () => new Promise((_resolve, reject) => {
        currentAbortSignal()!.addEventListener("abort", () => {
          cancelled();
          reject(DeviceError.cancelled("dumpsys aborted"));
        }, { once: true });
        entered.resolve();
      });
      const pending = server.kernel.invoke("waitForPage", [
        { kind: "start", id: 1, deadlineMs: Date.now() + 5000, timeoutMs: 5000 },
      ]);
      await entered.promise;
      const rejection = expect(pending).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/^\[timeout\] op=waitForPage \| detail: Operation cancelled .* \| next: .+/),
      });
      if (action === "close") await session.close();
      server.kernel.endRun(scope);
      await rejection;
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(session.treeReads.active).toBeNull();
      expect(scope.abortWait).toBeUndefined();
      expect(scope.calls).toEqual([expect.objectContaining({
        op: "waitForPage", detail: expect.stringMatching(/^error cancelled \(polls=1\) \d+\.\ds$/),
      })]);
      await session.runDir.flush();
      const rows = readTraceRows(session.runDir.tracePath()).filter(r => r.op === "waitForPage");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        ok: false, error_code: "cancelled", result: { polls: 1, matched: false, timedOut: false },
      });
      expect(rows[0]).not.toHaveProperty("tree");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Session.close interrupts a pending waitFor read and wraps its asynchronous rejection", async () => {
    const tmp = createTestWorkspace();
    const entered = createDeferred();
    const release = createDeferred<string>();
    const provider = createAbortAwareProvider({
      onTree: async () => {
        entered.resolve();
        return release.promise;
      },
    });
    const server = new TeaServer({ sessions: new SessionManager(() => provider) });
    try {
      await createDirectToolHandlers(server).get("preflight")!({
        platform: "android", workspace_root: tmp, goal: "Close a waiting session",
      });
      const session = server.sessions.requireActive();
      const scope = server.kernel.beginRun(1);
      const pending = server.kernel.invoke("waitFor", [
        { kind: "start", id: 1, deadlineMs: Date.now() + 5000, timeoutMs: 5000 },
      ]);
      await entered.promise;
      const rejection = expect(pending).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/^\[timeout\] op=waitFor \| detail: Operation cancelled .* \| next: .+/),
      });
      await Promise.all([session.close(), rejection]);
      release.resolve("[200x300]");
      server.kernel.flushInFlightAsAborted(scope);
      await server.kernel.finalizeRun(scope);
      server.kernel.endRun(scope);
      expect(session.treeReads.active).toBeNull();
      expect(scope.calls).toHaveLength(1);
      expect(scope.calls[0]).toMatchObject({
        op: "waitFor", detail: expect.stringMatching(/^error cancelled \(polls=1\) \d+\.\ds$/),
      });
      const rows = readTraceRows(session.runDir.tracePath()).filter(r => r.op === "waitFor");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        ok: false, error_code: "cancelled", duration_ms: expect.any(Number),
        result: { polls: 1, matched: false, timedOut: false },
      });
      expect(rows[0]).not.toHaveProperty("tree");
      expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(0);
    } finally {
      release.resolve("[200x300]");
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(["error", "matched", "timedOut"] as const)(
    "preserves the waitFor %s outcome contract when Session.close races the finish RPC",
    async (outcome) => {
      const tmp = createTestWorkspace();
      const server = new TeaServer({ sessions: new SessionManager(() => createAbortAwareProvider()) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Close while finishing" });
        const session = server.sessions.requireActive();
        const invoke = server.kernel.invoke.bind(server.kernel);
        const finishes: unknown[] = [];
        // Close exactly between the worker sending finish and the real kernel handling it.
        vi.spyOn(server.kernel, "invoke").mockImplementation(async (method, args) => {
          const step = args[0] as { kind?: string; outcome?: string };
          if (method === "waitFor" && step.kind === "finish") {
            finishes.push(step.outcome);
            await session.close();
          }
          return invoke(method, args);
        });
        const selector = outcome === "error" ? 'throw Error("original callback failure")' :
          outcome === "matched" ? "return s.roots[0]" : "return null";
        const result = await tools.get("tea_run_code")!({
          description: "Interrupt an active wait at finish",
          code: `await tea.waitFor(s => { ${selector} }, { timeoutMs: ${outcome === "timedOut" ? 260 : 3000} });`,
        });
        const output = textOf(result);
        expect(finishes).toEqual([outcome]);
        expect(result.isError).toBe(true);
        if (outcome === "error") {
          expect(output).toContain("original callback failure");
          expect(output).not.toContain("Run or session is no longer active");
        } else {
          expect(output).toContain("[timeout] op=waitFor | detail: Run or session is no longer active.");
        }
        expect(output.match(/waitFor\s+error cancelled \(polls=\d+\) \d+\.\ds/g)).toHaveLength(1);
        expect(session.treeReads.active).toBeNull();
        const rows = readTraceRows(session.runDir.tracePath()).filter(r => r.op === "waitFor");
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ ok: false, error_code: "cancelled", duration_ms: expect.any(Number) });
        expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(1);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("cancels waitFor during pacing without another sample or duplicate evidence", async () => {
    const tmp = createTestWorkspace();
    const provider = createAbortAwareProvider();
    const tree = vi.spyOn(provider, "tree");
    const server = new TeaServer({sessions:new SessionManager(()=>provider)});
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform:"android", goal:"Check wait pacing cancellation", workspace_root:tmp });
      const session = server.sessions.requireActive();
      const original = session.treeReads.beforeRead.bind(session.treeReads);
      const entered = createDeferred();
      vi.spyOn(session.treeReads,"beforeRead").mockImplementation((regular,signal,wait)=>{
        const pending = original(regular,signal,wait);
        if (wait?.polls===1) entered.resolve();
        return pending;
      });
      const ctrl = new AbortController();
      const pending = tools.get("tea_run_code")!({description:"Cancel between tree reads",code:
        "await tea.waitFor(()=>null,{timeoutMs:5000})"}, ctrl.signal);
      await entered.promise;
      ctrl.abort();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(tree).toHaveBeenCalledTimes(1);
      expect(textOf(result).match(/waitFor\s+error/g)).toHaveLength(1);
      const rows = readTraceRows(session.runDir.tracePath()).filter(r=>r.op==="waitFor");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ok:false,tree:expect.stringMatching(/^trees\//),result:{polls:1,matched:false,timedOut:false}});
      expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(1);
      expect(session.treeReads.active).toBeNull();
    } finally {await server.dispose();fs.rmSync(tmp,{recursive:true,force:true});}
  });

  it.each(["waitFor", "waitForPage"] as const)(
    "%s keeps the last complete pair when the next page read hits the deadline after tree success",
    async method => {
      const tmp = createTestWorkspace();
      const provider = createAbortAwareProvider();
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      const tools = createDirectToolHandlers(server);
      try {
        await tools.get("preflight")!({ platform: "android", workspace_root: tmp, goal: "Page timeout" });
        const session = server.sessions.requireActive();
        const completed = "[200x300]\nd0 @first1 Button [0,0][80,60]";
        const tree = vi.spyOn(provider, "tree")
          .mockResolvedValueOnce({ tree: completed })
          .mockResolvedValueOnce({ tree: "[500x600]" });
        const abort = vi.fn();
        const page = vi.spyOn(provider, "page").mockResolvedValueOnce("demo/.Loading")
          .mockImplementationOnce(() => new Promise((_resolve, reject) => {
            currentAbortSignal()!.addEventListener("abort", () => {
              abort();
              reject(DeviceError.cancelled("dumpsys interrupted"));
            }, { once: true });
          }));
        const result = await tools.get("tea_run_code")!({
          description: "Ignore the incomplete second pair",
          code: method === "waitFor"
            ? 'inspect("timeout", await tea.waitFor(s => s.page === "demo/.Loading" ? null : s.roots[0], { timeoutMs: 600, optional: true }))'
            : 'inspect("timeout", await tea.waitForPage("Detail", { timeoutMs: 600, optional: true }))',
        });
        expect(result.isError, textOf(result)).toBe(false);
        expect(textOf(result)).toContain("timeout null");
        expect(textOf(result).match(new RegExp(`${method}\\s+timed out \\(polls=2\\)`, "g"))).toHaveLength(1);
        expect(tree).toHaveBeenCalledTimes(2);
        expect(page).toHaveBeenCalledTimes(2);
        expect(abort).toHaveBeenCalledTimes(1);
        expect(session.treeReads.active).toBeNull();
        expect(session.geometry).toEqual({ width: 200, height: 300 });
        const rows = readTraceRows(session.runDir.tracePath()).filter(row => row.op === method);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          ok: true, page: "demo/.Loading", tree: "trees/0001-uitree.txt",
          result: { polls: 2, matched: false, timedOut: true },
        });
        expect(fs.readdirSync(session.runDir.treesPath())).toEqual(["0001-uitree.txt"]);
        expect(fs.readFileSync(path.join(session.runDir.treesPath(), "0001-uitree.txt"), "utf8")).toBe(completed);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(["waitFor", "waitForPage"] as const)(
    "%s drains both reads on a page error and releases the queue with one failed summary",
    async method => {
      const tmp = createTestWorkspace();
      const entered = createDeferred();
      const release = createDeferred();
      const provider = createAbortAwareProvider();
      const server = new TeaServer({ sessions: new SessionManager(() => provider) });
      try {
        await createDirectToolHandlers(server).get("preflight")!({
          platform: "android", workspace_root: tmp, goal: "Propagate page errors",
        });
        const session = server.sessions.requireActive();
        const scope = server.kernel.beginRun(1);
        const order: string[] = [];
        provider.tree = async () => {
          order.push("tree");
          await release.promise;
          order.push("tree settled");
          return { tree: "[300x400]", page: "bundled" };
        };
        provider.page = async () => {
          order.push("page failed");
          entered.resolve();
          throw DeviceError.command("dumpsys failed");
        };
        const pending = server.kernel.invoke(method, [
          { kind: "start", id: 1, deadlineMs: Date.now() + 3000, timeoutMs: 3000 },
        ]);
        const rejection = expect(pending).rejects.toMatchObject({
          code: "command_failed",
          message: expect.stringContaining(`[command_failed] op=${method} | detail: dumpsys failed`),
        });
        await entered.promise;
        const next = session.serialize(async () => { order.push("next"); });
        await new Promise(resolve => setImmediate(resolve));
        expect(order).toEqual(["tree", "page failed"]);
        release.resolve();
        await Promise.all([rejection, next]);
        expect(order).toEqual(["tree", "page failed", "tree settled", "next"]);
        expect(session.treeReads.active).toBeNull();
        expect(scope.abortWait).toBeUndefined();
        server.kernel.endRun(scope);
        expect(scope.calls).toEqual([expect.objectContaining({
          op: method, detail: expect.stringMatching(/^error command_failed \(polls=1\) \d+\.\ds$/),
        })]);
        await session.runDir.flush();
        const rows = readTraceRows(session.runDir.tracePath()).filter(row => row.op === method);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          ok: false, error_code: "command_failed", page: null,
          result: { polls: 1, matched: false, timedOut: false },
        });
        expect(rows[0]).not.toHaveProperty("tree");
        expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(0);
      } finally {
        release.resolve();
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("limits waitFor reads without cancelling the session and propagates external cancellation", async () => {
    const tmp = createTestWorkspace();
    let entered = createDeferred();
    let aborted = 0;
    const provider = createAbortAwareProvider({
      onTree: (signal) => new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted++;
          reject(DeviceError.timeout("aborted capture"));
        }, { once: true });
        entered.resolve();
      }),
    });
    const server = new TeaServer({ sessions: new SessionManager(() => provider) });
    const tools = createDirectToolHandlers(server);
    try {
      await tools.get("preflight")!({ platform: "android", goal: "Check deadline", workspace_root: tmp });
      const code = (timeoutMs: number) => ({
        description: "Check wait cancellation",
        code: `inspect(await tea.waitFor(s => s.roots[0], {timeoutMs:${timeoutMs}, optional: true}))`,
        timeout_ms: 5000,
      });
      const timeout = await tools.get("tea_run_code")!(code(200));
      expect(timeout.isError).toBe(false);
      expect((timeout.content[0] as { text: string }).text).toContain("timed out");
      expect(aborted).toBe(1);
      entered = createDeferred();
      const controller = new AbortController();
      const cancelled = tools.get("tea_run_code")!(code(3000), controller.signal);
      await entered.promise;
      controller.abort();
      const result = await cancelled;
      expect(result.isError).toBe(true);
      expect(textOf(result).match(/waitFor\s+error/g)).toHaveLength(1);

      // Default (non-optional) waitFor & waitForPage must also propagate external abort rather than converting to wait_timeout
      for (const defaultWaitCode of [
        "await tea.waitFor(s => s.roots[0], { timeoutMs: 3000 })",
        'await tea.waitForPage("Detail", { timeoutMs: 3000 })',
      ]) {
        entered = createDeferred();
        const ctrl = new AbortController();
        const pending = tools.get("tea_run_code")!(
          { description: "Abort default non-optional wait", code: defaultWaitCode, timeout_ms: 5000 },
          ctrl.signal,
        );
        await entered.promise;
        ctrl.abort();
        const res = await pending;
        expect(res.isError).toBe(true);
        expect(textOf(res)).not.toContain("[wait_timeout]");
      }

      const session = server.sessions.requireActive();
      const rows = readTraceRows(session.runDir.tracePath()).filter(row => row.op === "waitFor");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ok:true,result:{polls:1,timedOut:true,matched:false}});
      expect(rows[1]).toMatchObject({ok:false,result:{polls:1,timedOut:false,matched:false}});
      expect(rows[2]).toMatchObject({ok:false,result:{polls:1,timedOut:false,matched:false}});
      expect(rows.every(r => !r.tree)).toBe(true);
      const pageRows = readTraceRows(session.runDir.tracePath()).filter(row => row.op === "waitForPage");
      expect(pageRows).toHaveLength(1);
      expect(pageRows[0]).toMatchObject({ok:false,result:{polls:1,timedOut:false,matched:false}});
      expect(fs.readdirSync(session.runDir.treesPath())).toHaveLength(0);
      expect(aborted).toBe(4);
      expect(server.sessions.getActive()?.closed).toBe(false);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts in-flight tea_run_code awaiting hung device RPC immediately, clears REPL cleanly, and unblocks internal reset", async () => {
    const tmp = createTestWorkspace();
    let treeAbortCount = 0;
    let enteredTree = createDeferred();
    const provider = createAbortAwareProvider({
      onTree: (sig) => {
        enteredTree.resolve();
        return new Promise<string>((_resolve, reject) => {
          sig?.addEventListener(
            "abort",
            () => {
              treeAbortCount += 1;
              reject(DeviceError.timeout("Request /tree cancelled."));
            },
            { once: true },
          );
        });
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Mid-flight RPC abort and reset",
        workspace_root: tmp,
      });
      const traceAbs = path.join(tmp, extractTraceRel(pre));

      await tools.get("tea_run_code")!({
        description: "Set variable before abort",
        code: `const beforeAbort = "hello"; inspect(beforeAbort);`,
      });

      // 1. Mid-flight MCP AbortSignal cancels hung tea.uiTree()
      enteredTree = createDeferred();
      const ac = new AbortController();
      const midRun = tools.get("tea_run_code")!(
        {
          description: "Hung uiTree waiting on device",
          timeout_ms: 10_000,
          code: `await tea.uiTree(); inspect("unreachable");`,
        },
        ac.signal,
      );
      await enteredTree.promise;
      const cancelAt = Date.now();
      ac.abort();
      const midRes = await midRun;
      expect(Date.now() - cancelAt).toBeLessThan(1000);
      expect(midRes.isError).toBe(true);
      const midText = (midRes.content[0] as { text: string }).text;
      expect(midText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(midText).not.toContain("[timeout] [timeout]");
      expect(midText).toContain("timeline:");
      expect(midText).toContain("uiTree                error timeout");
      expect(midText).toContain("cleared");
      expect(treeAbortCount).toBe(1);
      const traceAfterMid = readTraceRows(traceAbs);
      const midTreeIdx = traceAfterMid.findIndex(
        (r) => r.type === "observe" && r.op === "uiTree" && r.ok === false && r.error_code === "timeout",
      );
      const midEndIdx = traceAfterMid.findIndex(
        (r) => r.type === "run_code_end" && r.ok === false,
      );
      expect(midTreeIdx).toBeGreaterThanOrEqual(0);
      expect(midEndIdx).toBeGreaterThan(midTreeIdx);

      const postCancel = await tools.get("tea_run_code")!({
        description: "Verify prior_state_cleared reminder and recovery",
        code: `inspect(typeof beforeAbort);`,
      });
      expect(postCancel.isError).toBe(false);
      const postCancelText = textOf(postCancel);
      expect(postCancelText).toContain("inspect               undefined");
      expect(postCancelText).toContain("<system-reminder>");
      expect(postCancelText).toContain("cleared");

      // 2. Internal server.repl.reset() while another tea_run_code is hung in provider.tree()
      enteredTree = createDeferred();
      const hungRun = tools.get("tea_run_code")!({
        description: "Hung uiTree unblocked by internal reset",
        timeout_ms: 10_000,
        code: `await tea.uiTree();`,
      });
      await enteredTree.promise;
      const tReset = Date.now();
      const [resetRes, hungRes] = await Promise.all([
        server.repl.reset(),
        hungRun,
      ]);
      expect(Date.now() - tReset).toBeLessThan(1200);
      expect(resetRes.hadActiveWorker).toBe(true);
      expect(hungRes.isError).toBe(true);
      expect(treeAbortCount).toBe(2);

      // P1-A4: Next run after explicit internal reset MUST NOT emit spurious REPL-cleared reminder
      const afterExplicitReset = await tools.get("tea_run_code")!({
        description: "Verify no spurious cleared reminder after explicit reset",
        code: `inspect("clean-after-reset");`,
      });
      expect(afterExplicitReset.isError).toBe(false);
      const afterResetText = textOf(afterExplicitReset);
      expect(afterResetText).toContain("inspect               clean-after-reset");
      expect(afterResetText).not.toContain("REPL runtime state was cleared");
      expect(afterResetText).not.toContain("<system-reminder>");

      const traceRows = readTraceRows(traceAbs);
      const ended = traceRows.filter((r) => r.type === "run_code_end" && r.ok === false);
      expect(ended.length).toBeGreaterThanOrEqual(2);
      for (const endRow of ended) {
        expect(endRow.repl_state).toBe("cleared");
        expect(
          traceRows.some(
            (r) =>
              Number(r.seq) > Number(endRow.seq) &&
              r.run_code_id === endRow.run_code_id &&
              r.type === "observe",
          ),
        ).toBe(false);
      }
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels landing during slow device teardown without closing session or clearing REPL", async () => {
    const tmp = createTestWorkspace();
    const landingStarted = createDeferred<void>();

    const provider = createAbortAwareProvider({
      onPerform: async (sig) => {
        landingStarted.resolve();
        await new Promise<void>((_, reject) => {
          if (sig?.aborted) {
            reject(DeviceError.timeout("landing cancelled."));
            return;
          }
          sig?.addEventListener(
            "abort",
            () => reject(DeviceError.timeout("landing cancelled.")),
            { once: true },
          );
        });
        return "dispatched";
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Landing teardown cancel keeps session alive",
        workspace_root: tmp,
      });

      await tools.get("tea_run_code")!({
        description: "Set variable before cancelled landing",
        code: `const stillHere = "kept"; inspect(stillHere);`,
      });

      const ac = new AbortController();
      const landPromise = tools.get("landing")!(
        { reason: "completed", note: "Try landing" },
        ac.signal,
      );
      await landingStarted.promise;
      const cancelAt = Date.now();
      ac.abort();
      const landRes = await landPromise;
      expect(Date.now() - cancelAt).toBeLessThan(1500);
      expect(landRes.isError).toBe(true);
      expect((landRes.content[0] as { text: string }).text).toContain("[timeout]");

      expect(server.sessions.getActive()).not.toBeNull();
      const checkRepl = await tools.get("tea_run_code")!({
        description: "Verify REPL intact after cancelled landing",
        code: `inspect(stillHere);`,
      });
      expect(checkRepl.isError).toBe(false);
      expect(textOf(checkRepl)).toContain("inspect               kept");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never duplicates [code] prefix in error text or trace.jsonl when kernel throws coded DeviceErrors", async () => {
    const tmp = createTestWorkspace();
    const provider = createAbortAwareProvider({
      supportsElementRef: true,
      onTree: async () => "[1080x2400 rotation=0]\nd0 @miss01 Button [0,0][80,80]",
      onPerform: async () => {
        throw DeviceError.failure("stale_element", 'Node is no longer visible.');
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify single [code] prefix",
        workspace_root: tmp,
      });
      const traceAbs = path.join(tmp, extractTraceRel(pre));

      const res = await tools.get("tea_run_code")!({
        description: "Uncaught kernel error preserves single bracketed code",
        code: `await (await tea.uiTree()).byRef("@miss01").click();`,
      });
      expect(res.isError).toBe(false);
      const errText = (res.content[0] as { text: string }).text;
      expect(errText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[stale_element\] op=click/);
      expect(errText).not.toContain("[stale_element] [stale_element]");
      expect(errText).toContain('>>> click("@miss01")  error stale_element');

      const rows = readTraceRows(traceAbs);
      const endRow = rows.findLast((r) => r.type === "run_code_end") as
        | Record<string, unknown>
        | undefined;
      expect(endRow).toBeDefined();
      expect(String(endRow!.error)).toMatch(/^\[stale_element\] op=click/);
      expect(String(endRow!.error)).not.toContain("[stale_element] [stale_element]");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles real MCP notifications/cancelled, listTools platform-neutrality check, and transport close via InMemoryTransport", async () => {
    const tmp = createTestWorkspace();
    const enteredTree = createDeferred();
    const provider = createAbortAwareProvider({
      onTree: (sig) => {
        enteredTree.resolve();
        return new Promise<string>((_resolve, reject) => {
          sig?.addEventListener("abort", () => reject(DeviceError.timeout("cancelled")), {
            once: true,
          });
        });
      },
    });
    const tea = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const { server } = createTeaMcpServer(tea);
    const client = new Client({ name: "cancel-test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([
        "preflight",
        "landing",
        "tea_get_api_reference",
        "tea_run_code",
      ]);
      expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(600);
      for (const t of listed.tools) {
        const schemaJson = JSON.stringify({ description: t.description, inputSchema: t.inputSchema });
        expect(schemaJson).not.toMatch(/\badb\b|uiautomator|accessibilityservice/i);
        expect(schemaJson).not.toMatch(/waitForDelay|waitForText/);
      }

      const preRes = await client.callTool({
        name: "preflight",
        arguments: {
          platform: "android",
          goal: "Protocol cancellation and close",
          workspace_root: tmp,
        },
      });
      expect(preRes.isError).not.toBe(true);
      expect(tea.sessions.getActive()).not.toBeNull();

      const ac = new AbortController();
      const hangPromise = client.callTool(
        {
          name: "tea_run_code",
          arguments: {
            description: "Hang on uiTree until MCP notification cancels",
            timeout_ms: 10_000,
            code: `const marker = 1; await tea.uiTree();`,
          },
        },
        { signal: ac.signal },
      );
      await enteredTree.promise;
      const cancelAt = Date.now();
      ac.abort("stop now");
      await expect(hangPromise).rejects.toThrow();
      expect(Date.now() - cancelAt).toBeLessThan(1000);

      const nextRes = await client.callTool({
        name: "tea_run_code",
        arguments: {
          description: "Verify worker restarted cleanly after MCP cancel",
          code: `inspect(typeof marker);`,
        },
      });
      expect(nextRes.isError).not.toBe(true);
      expect(nextRes.structuredContent).toBeUndefined();
      const nextText = textOf(nextRes);
      expect(nextText).toContain("inspect               undefined");
      expect(nextText).toContain("<system-reminder>");
      expect(nextText).toContain("cleared");

      // Unknown tool name rejects with ProtocolError(-32602 InvalidParams) in SDK v2
      let unknownErr: unknown;
      try {
        await client.callTool({
          name: "nonexistent_tea_tool",
          arguments: {},
        });
      } catch (err) {
        unknownErr = err;
      }
      expect(unknownErr).toBeInstanceOf(ProtocolError);
      expect((unknownErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
      expect((unknownErr as ProtocolError).message).toMatch(/not found/i);

      await client.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(tea.sessions.getActive()).toBeNull();
    } finally {
      await Promise.allSettled([client.close(), server.close(), tea.dispose()]);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts an in-flight tea.fastFindByImage() call immediately when tea_run_code times out", async () => {
    const tmp = createTestWorkspace();
    let fastAborted = false;
    const enteredFast = createDeferred();
    const provider = createAbortAwareProvider({});
    const fakeJev = {
      config: {
        provider: "typesafe",
        apiKey: "k",
        baseUrl: "https://api.typesafe.ai",
        model: "jev-latest",
        timeoutMs: 30_000,
        longContext: true,
      },
      async locate(_req: unknown, signal?: AbortSignal) {
        enteredFast.resolve();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            fastAborted = true;
            reject(new Error("aborted"));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
      jevService: fakeJev as never,
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Abort hung tea.fastFindByImage",
        workspace_root: tmp,
      });

      const startedAt = Date.now();
      const res = await tools.get("tea_run_code")!({
        description: "Hang on tea.fastFindByImage until timeout",
        timeout_ms: 250,
        code: `const shot = await tea.screenshot();\nawait tea.fastFindByImage(shot, "Ready button");`,
      });
      await enteredFast.promise;
      expect(res.isError).toBe(true);
      expect(fastAborted).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(2000);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs pollDeviceEvents before perform('landing') and skips perform('landing') if cancelled during poll (P0-1)", async () => {
    const tmp = createTestWorkspace();
    const callOrder: string[] = [];
    let holdUiSignals = false;
    const uiSignalsEntered = createDeferred<void>();

    const baseProvider = createAbortAwareProvider({
      onPerform: async () => {
        callOrder.push("perform:landing");
        return "ok";
      },
    });
    const provider: DeviceProvider = {
      ...baseProvider,
      async uiSignals(): Promise<UiSignals> {
        callOrder.push("uiSignals");
        if (holdUiSignals) {
          const sig = currentAbortSignal();
          uiSignalsEntered.resolve();
          await new Promise<void>((_, reject) => {
            if (sig?.aborted) {
              reject(DeviceError.timeout("uiSignals cancelled"));
              return;
            }
            sig?.addEventListener("abort", () => reject(DeviceError.timeout("uiSignals cancelled")), {
              once: true,
            });
          });
        }
        return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify landing event poll order",
        workspace_root: tmp,
      });

      // 1. Cancel during pollDeviceEvents -> perform("landing") MUST NOT be called
      holdUiSignals = true;
      callOrder.length = 0;
      const ac = new AbortController();
      const cancelledLanding = tools.get("landing")!(
        { reason: "completed", note: "Cancel mid-poll" },
        ac.signal,
      );
      await uiSignalsEntered.promise;
      ac.abort();
      const cancelRes = await cancelledLanding;
      expect(cancelRes.isError).toBe(true);
      expect(textOf(cancelRes)).toContain("[timeout]");
      expect(callOrder).toEqual(["uiSignals"]);
      expect(server.sessions.getActive()).not.toBeNull();

      // 2. Normal landing -> uiSignals runs strictly BEFORE perform("landing")
      holdUiSignals = false;
      callOrder.length = 0;
      const okRes = await tools.get("landing")!({
        reason: "completed",
        note: "Finished",
      });
      expect(okRes.isError).not.toBe(true);
      expect(callOrder).toEqual(["uiSignals", "perform:landing"]);
      expect(server.sessions.getActive()).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing session when preflight fails validation and cleans up if cancelled during repl.reset (P1-A8)", async () => {
    const tmp = createTestWorkspace();
    const provider = createAbortAwareProvider();
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre1 = await tools.get("preflight")!({
        platform: "android",
        goal: "Initial valid session",
        workspace_root: tmp,
      });
      expect(pre1.isError).not.toBe(true);
      const originalSession = server.sessions.getActive();
      expect(originalSession).not.toBeNull();

      // Invalid workspace_root MUST fail without closing existing active session
      const badPre = await tools.get("preflight")!({
        platform: "android",
        goal: "Bad workspace",
        workspace_root: path.join(tmp, "does-not-exist-dir"),
      });
      expect(badPre.isError).toBe(true);
      expect(server.sessions.getActive()).toBe(originalSession);
      expect(originalSession!.closed).toBe(false);

      // Cancelling preflight during repl.reset when replacing an active session cleans up and returns timeout error
      const resetEntered = createDeferred<void>();
      const origReset = server.repl.reset.bind(server.repl);
      server.repl.reset = async (sig?: AbortSignal) => {
        resetEntered.resolve();
        await new Promise<void>((resolve) => {
          if (sig?.aborted) {
            resolve();
            return;
          }
          sig?.addEventListener("abort", () => resolve(), { once: true });
        });
        return origReset(sig);
      };

      const ac = new AbortController();
      const replacePromise = tools.get("preflight")!(
        {
          platform: "android",
          goal: "Cancelled during repl.reset",
          workspace_root: tmp,
        },
        ac.signal,
      );
      await resetEntered.promise;
      ac.abort();
      const replaceRes = await replacePromise;
      expect(replaceRes.isError).toBe(true);
      expect(textOf(replaceRes)).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cleans up newly started session if preflight is aborted during provider.runtimeInfo() (A1 Ruling #6)", async () => {
    const tmp = createTestWorkspace();
    const runtimeEntered = createDeferred<void>();
    const baseProvider = createAbortAwareProvider();
    const provider: DeviceProvider = {
      ...baseProvider,
      platform: "ios-simulator",
      async runtimeInfo() {
        const sig = currentAbortSignal();
        runtimeEntered.resolve();
        await new Promise<void>((_, reject) => {
          if (sig?.aborted) {
            reject(DeviceError.timeout("runtimeInfo cancelled"));
            return;
          }
          sig?.addEventListener("abort", () => reject(DeviceError.timeout("runtimeInfo cancelled")), {
            once: true,
          });
        });
        return { hardwareKeyboardConnected: true };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const ac = new AbortController();
      const prePromise = tools.get("preflight")!(
        {
          platform: "ios-simulator",
          goal: "Cancel preflight during runtimeInfo",
          workspace_root: tmp,
        },
        ac.signal,
      );
      await runtimeEntered.promise;
      const startedSession = server.sessions.getActive();
      expect(startedSession).not.toBeNull();

      ac.abort();
      const res = await prePromise;
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();
      expect(startedSession!.closed).toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it("cancels queued and running scripts at a session boundary and rejects work during binding", async () => {
  const tmp = createTestWorkspace();
  const started = createDeferred<void>();
  const binding = createDeferred<void>();
  const finish = createDeferred<void>();
  let attempts = 0;
  let actions = 0;
  const provider = createAbortAwareProvider({
    onPrepare: async () => {
      if (++attempts === 2) { binding.resolve(); await finish.promise; }
    },
    onTree: async () => { started.resolve(); return "[100x100 rotation=0]"; },
    onPerform: async () => { actions++; return "ok"; },
  });
  const server = new TeaServer({sessions:new SessionManager(()=>provider)});
  const tools = createDirectToolHandlers(server);
  const pre = () => tools.get("preflight")!({platform:"android",goal:"test isolation",workspace_root:tmp});
  const run = (code:string) => tools.get("tea_run_code")!({description:"test ownership",code});
  try {
    expect((await pre()).isError).not.toBe(true);
    const busy=run("await tea.uiTree();await new Promise(r=>setTimeout(r, 12000))");
    await started.promise;
    const queued=run("const leaked = 1;await tea.click([3,5])");
    const replace=pre();
    await binding.promise;
    expect((await run("await tea.click([9,9])")).isError).toBe(true);
    finish.resolve();
    expect((await replace).isError).not.toBe(true);
    expect((await busy).isError).toBe(true);
    expect((await queued).isError).toBe(true);
    expect(textOf(await run("inspect(typeof leaked)"))).toContain("undefined");
    expect(actions).toBe(0);
    expect((await run("await tea.click([4,5])")).isError).not.toBe(true);
    expect(actions).toBe(1);
  } finally {
    finish.resolve();
    await server.dispose();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

it("closes locally and records a warning when landing is unconfirmed", async () => {
  const tmp = createTestWorkspace();
  const server = new TeaServer({sessions:new SessionManager(()=>createAbortAwareProvider({
    onPerform: async () => { throw new Error("offline"); },
  }))});
  const tools = createDirectToolHandlers(server);
  try {
    await tools.get("preflight")!({platform:"android",goal:"close test",workspace_root:tmp});
    const file=path.join(server.sessions.requireActive().runDir.absPath(),"trace.jsonl");
    const result=await tools.get("landing")!({reason:"completed",note:"done"});
    expect(textOf(result)).toContain("warning: Device did not confirm");
    expect(server.sessions.getActive()).toBeNull();
    expect(readTraceRows(file).at(-1)).toMatchObject({type:"session_end",warning:expect.stringContaining("did not confirm")});
  } finally {
    await server.dispose();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

it("keeps bindings on invalid preflight but returns to clean offline mode if run directory creation fails", async () => {
  const root = createTestWorkspace();
  const server = new TeaServer({sessions: new SessionManager(() => createAbortAwareProvider())});
  const tools = createDirectToolHandlers(server);
  const start = (workspace_root: string) => tools.get("preflight")!({platform:"android", workspace_root, goal:"test initialization"});
  const run = (code: string) => tools.get("tea_run_code")!({description:"test bindings",code});
  try {
    await start(root);
    const current = server.sessions.requireActive();
    expect((await run('const original = "retained"')).isError).not.toBe(true);
    expect((await start("relative")).isError).toBe(true);
    expect(server.sessions.requireActive()).toBe(current);
    expect(textOf(await run("inspect(original)"))).toContain("retained");
    const other = path.join(root,"other");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other,"runs"),"existing");
    expect((await start(other)).isError).toBe(true);
    expect(current.closed).toBe(true);
    expect(server.sessions.transitioning).toBe(false);
    expect(server.sessions.getActive()).toBeNull();
    expect(fs.readFileSync(path.join(other,"runs"),"utf8")).toBe("existing");
    const check = await run(`inspect(typeof original,(await tea.getCapabilities()).activeSession)`);
    expect(textOf(check)).toContain("undefined false");
    expect((await start(root)).isError).not.toBe(true);
  } finally {
    await server.dispose();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

it("stops pending input on landing even after the worker has returned", async () => {
  const tmp = createTestWorkspace();
  const entered = createDeferred();
  const finalize = createDeferred();
  const release = createDeferred();
  const seen: string[] = [];
  const provider = createAbortAwareProvider();
  provider.perform = async (_conn, op, body) => {
    seen.push(op === "click_screen" ? `click ${body.x}` : op);
    if (seen.length === 1) {
      entered.resolve();
      await release.promise;
    }
    return "dispatched";
  };
  const server = new TeaServer({sessions: new SessionManager(() => provider)});
  const tools = createDirectToolHandlers(server);
  const original = server.kernel.finalizeRun.bind(server.kernel);
  vi.spyOn(server.kernel, "finalizeRun").mockImplementation((...args) => {
    finalize.resolve();
    return original(...args);
  });
  try {
    await tools.get("preflight")!({platform:"android", workspace_root:tmp, goal:"drain"});
    const file = path.join(server.sessions.requireActive().runDir.absPath(), "trace.jsonl");
    const run = tools.get("tea_run_code")!({
      description:"queue two taps then return",
      code:"void tea.click([11,22]).catch(()=>{}); void tea.click([33,44]).catch(()=>{});",
    });
    await Promise.all([entered.promise,finalize.promise]);
    const close = tools.get("landing")!({reason:"completed",note:"queue"});
    release.resolve();
    const [result, receipt] = await Promise.all([run, close]);
    expect(receipt.isError).not.toBe(true);
    expect(seen).toEqual(["click 11","landing"]);
    expect(result.isError).toBe(true);
    const calls = readTraceRows(file).filter(row => row.op === "click");
    expect(calls.map(row => row.ok)).toEqual([true,false]);
    expect(readTraceRows(file).at(-1)?.type).toBe("session_end");
  } finally {
    release.resolve();
    await server.dispose();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

it("serializes the entire preflight including metadata before the next replacement", async () => {
  const tmp = createTestWorkspace();
  const entered = createDeferred();
  const release = createDeferred();
  const order: string[] = [];
  let count = 0;
  const server = new TeaServer({sessions: new SessionManager(() => {
    const id = ++count;
    const provider = createAbortAwareProvider();
    provider.runtimeInfo = async () => {
      if (id === 1) {
        entered.resolve();
        await release.promise;
      }
      return {};
    };
    return provider;
  })});
  const tools = createDirectToolHandlers(server);
  const pre = async (goal: string, signal?: AbortSignal) => {
    const result = await tools.get("preflight")!({platform:"android", workspace_root:tmp, goal},signal);
    if (!result.isError) order.push(goal);
    return result;
  };
  try {
    const a = pre("first");
    await entered.promise;
    const first = server.sessions.requireActive();
    const cancel = new AbortController();
    const pending = tools.get("landing")!({reason:"completed",note:"cancelled waiter"},cancel.signal);
    cancel.abort();
    expect((await pending).isError).toBe(true);
    expect(server.sessions.requireActive()).toBe(first);
    expect(server.sessions.transitioning).toBe(true);
    const b = pre("second");
    await new Promise(resolve => setImmediate(resolve));
    const beforeRelease = count;
    release.resolve();
    await Promise.all([a,b]);
    expect(beforeRelease).toBe(1);
    expect(order).toEqual(["first","second"]);
    expect(server.sessions.requireActive().goal).toBe("second");
    const rows = readTraceRows(path.join(first.runDir.absPath(),"trace.jsonl"));
    expect(rows.map(row=>row.type)).toEqual(["session_start","session_end"]);
  } finally {
    release.resolve();
    await server.dispose();
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});
