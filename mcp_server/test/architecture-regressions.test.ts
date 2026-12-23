import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { raceWithAbort } from "../src/abort.js";
import { requestHelperBinary, requestHelperTextWithResponse } from "../src/device/helper-http.js";
import type { IosHostAdapter, IosHostConnection } from "../src/device/ios/host-adapter.js";
import { IosProvider } from "../src/device/ios/ios-provider.js";
import { parsePlistXml } from "../src/device/ios/plist.js";
import {
  UsbmuxForwarder,
  encodeUsbmuxPacket,
} from "../src/device/ios/device/usbmuxd.js";
import { serializePlistXml } from "../src/device/ios/plist.js";
import type { DeviceProvider } from "../src/device/types.js";
import { FAILURE_CODES, TeaError, isFailureCode } from "../src/errors.js";
import { errorDetail, failureSummary } from "../src/failure.js";
import { JevService } from "../src/jev/service.js";
import { MapCache, handleMapOverview } from "../src/map/index.js";
import { parseMarkdownDoc } from "../src/map/parser.js";
import { formatZodError } from "../src/protocol/index.js";
import { TeaServer } from "../src/server.js";
import { SessionManager } from "../src/session.js";
import { executeLanding, executePreflight } from "../src/tools.js";
import { createSolidPng } from "./png-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubProvider(overrides?: Partial<DeviceProvider>): DeviceProvider {
  const base: DeviceProvider = {
    platform: "android",
    capabilities: () => ({
      platform: "android",
      supportedKeys: ["home", "back", "enter"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: true,
    }),
    async prepare() {
      return { connection: { serial: "reg-stub-1" }, warnings: [] };
    },
    async deviceEpochMs() {
      return Date.now();
    },
    async page() {
      return "com.demo/.Main";
    },
    async tree() {
      return { tree: '[1080x2400 rotation=0]\nd0 @7k2mpq View [0,0][1080,2400]' };
    },
    async shot() {
      return {
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        meta: { width: 1080, height: 2400, format: "png" },
      };
    },
    async apps() {
      return [{ name: "Demo", appId: "com.demo" }];
    },
    async launch(_c, appId) {
      return appId;
    },
    async stop() {
      return;
    },
    async openUrl(_c, url) {
      return url;
    },
    async setClipboard(_c, text) {
      return text;
    },
    async pressKey(_c, key) {
      return key;
    },
    async perform() {
      return '{"ok":true}';
    },
    async waitTransient() {
      return { matched: false, timedOut: true, elapsedMs: 5 };
    },
    async uiSignals() {
      return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
    },
    async pollCrashes() {
      return { reports: [], maxEpochMs: null };
    },
    async pollSystemEvents(_c, _s, _p, _l, env) {
      return { events: [], anrs: [], maxEpochMs: null, updatedEnv: env, discoveredPackages: [] };
    },
  };
  return { ...base, ...overrides };
}

function readTraceEntries(runDirPath: string): Array<Record<string, unknown>> {
  const tracePath = path.join(runDirPath, "trace.jsonl");
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function textOf(res: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  return res.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Architecture regressions (P0-1..P0-8 & P1 invariants)", () => {
  it("P0-1: blocks constructor sandbox escape and preserves realm instanceof checks", async () => {
    const ws = makeTempDir("tea-reg-p01-");
    const server = new TeaServer({ sessions: new SessionManager(() => makeStubProvider()) });
    try {
      await server.sessions.start({
        platform: "android",
        goal: "sandbox isolation",
        workspace_root: ws,
      });

      const res = await server.repl.runCode({
        description: "sandbox escape check",
        code: `
          let processAccess = "none";
          try {
            const fn = (tea.click as unknown as { constructor: (s: string) => () => unknown }).constructor("return typeof process");
            processAccess = String(fn());
          } catch {
            processAccess = "blocked";
          }
          let fsAccess = "none";
          try {
            const fn = (inspect as unknown as { constructor: (s: string) => () => unknown }).constructor("return typeof require");
            fsAccess = String(fn());
          } catch {
            fsAccess = "blocked";
          }
          const shot = await tea.screenshot();
          const sleepPromise = tea.sleep(0);
          const shotIsObject = shot instanceof Object;
          const sleepIsPromise = sleepPromise instanceof Promise;
          await sleepPromise;
          inspect({
            processAccess,
            fsAccess,
            shotIsObject,
            sleepIsPromise,
            teaFrozen: Object.isFrozen(tea),
            hasGlobalProcess: typeof (globalThis as { process?: unknown }).process !== "undefined",
          });
        `,
      });
      expect(res.isError).not.toBe(true);
      const text = textOf(res);
      expect(text).toContain("shotIsObject: true");
      expect(text).toContain("sleepIsPromise: true");
      expect(text).toContain("teaFrozen: true");
      expect(text).toContain("hasGlobalProcess: false");
      expect(text).not.toContain("processAccess: 'object'");
      expect(text).not.toContain("fsAccess: 'function'");
    } finally {
      await server.dispose();
    }
  }, 15_000);

  it("P0-2: unawaited floating RPC from Run 1 cannot mutate device or bleed into Run 2 trace", async () => {
    const ws = makeTempDir("tea-reg-p02-");
    const performCalls: string[] = [];
    const server = new TeaServer({
      sessions: new SessionManager(() =>
        makeStubProvider({
          async perform(_c, op, body) {
            performCalls.push(`${op}:${JSON.stringify(body)}`);
            return '{"ok":true}';
          },
        }),
      ),
    });
    try {
      const { session } = await server.sessions.start({
        platform: "android",
        goal: "floating rpc isolation",
        workspace_root: ws,
      });

      const run1 = await server.repl.runCode({
        description: "run 1 schedules floating rpc",
        code: `
          setTimeout(() => { void tea.click([11, 22]); }, 20);
          inspect("run1-done");
        `,
      });
      expect(run1.isError).not.toBe(true);

      await new Promise((r) => setTimeout(r, 60));
      expect(performCalls).toEqual([]);

      const run2 = await server.repl.runCode({
        description: "run 2 clean",
        code: `inspect("run2-done");`,
      });
      expect(run2.isError).not.toBe(true);
      expect(performCalls).toEqual([]);

      const entries = readTraceEntries(session.runDir.absPath());
      const run2Clicks = entries.filter((e) => e.type === "action" && e.op === "click");
      expect(run2Clicks).toEqual([]);
    } finally {
      await server.dispose();
    }
  }, 15_000);

  it("P0-3: unawaited rejected RPC and throwing setTimeout callback do not crash persistent worker or wipe bindings", async () => {
    const ws = makeTempDir("tea-reg-p03-");
    const server = new TeaServer({
      sessions: new SessionManager(() =>
        makeStubProvider({
          async perform() {
            throw TeaError.failure("element_not_found", "floating reject");
          },
        }),
      ),
    });
    try {
      await server.sessions.start({
        platform: "android",
        goal: "worker crash containment",
        workspace_root: ws,
      });

      const run1 = await server.repl.runCode({
        description: "bind and trigger unhandled rejection + throwing timer",
        code: `
          const persistentValue = 42;
          void tea.click([10, 10]);
          setTimeout(() => { throw new Error("timer boom"); }, 5);
          await tea.sleep(40);
          inspect({ persistentValue });
        `,
      });
      expect(run1.isError).not.toBe(true);

      const run2 = await server.repl.runCode({
        description: "verify binding survived",
        code: `inspect({ survived: persistentValue });`,
      });
      expect(run2.isError).not.toBe(true);
      expect(textOf(run2)).toContain("survived: 42");
    } finally {
      await server.dispose();
    }
  }, 15_000);

  it("P0-4: wedged pollCrashes during finalizeRun after timeout does not deadlock ReplManager", async () => {
    const ws = makeTempDir("tea-reg-p04-");
    let releaseWedge!: () => void;
    const wedge = new Promise<void>((resolve) => {
      releaseWedge = resolve;
    });
    let wedgePoll = true;

    const server = new TeaServer({
      sessions: new SessionManager(() =>
        makeStubProvider({
          async pollCrashes() {
            if (wedgePoll) await wedge;
            return { reports: [], maxEpochMs: null };
          },
        }),
      ),
    });
    try {
      await server.sessions.start({
        platform: "android",
        goal: "finalizeRun timeout",
        workspace_root: ws,
      });

      const startedAt = Date.now();
      const timedOut = await server.repl.runCode({
        description: "timeout with wedged pollCrashes",
        timeoutMs: 120,
        code: `await tea.sleep(10_000);`,
      });
      expect(timedOut.isError).toBe(true);
      expect(textOf(timedOut)).toContain("timed out");
      expect(Date.now() - startedAt).toBeLessThan(8_500);

      wedgePoll = false;
      releaseWedge();

      const recovered = await server.repl.runCode({
        description: "post-timeout recovery",
        code: `inspect("recovered-ok");`,
      });
      expect(recovered.isError).not.toBe(true);
      expect(textOf(recovered)).toContain("recovered-ok");
    } finally {
      releaseWedge();
      await server.dispose();
    }
  }, 20_000);

  it("P0-5: raceWithAbort with already-aborted signal triggers zero unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const ac = new AbortController();
      ac.abort(new Error("already cancelled"));
      const lateReject = Promise.reject(new Error("late boom"));
      await expect(
        raceWithAbort(lateReject, ac.signal, () => TeaError.cancelled("aborted")),
      ).rejects.toMatchObject({ kind: "cancelled", code: "timeout", message: "aborted" });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("P0-6: executeLanding CAS refuses to kill a concurrent replacement session", async () => {
    const ws = makeTempDir("tea-reg-p06-");
    const sm = new SessionManager(() => makeStubProvider());
    const server = new TeaServer({ sessions: sm });
    try {
      const { session: sessionA } = await sm.start({
        platform: "android",
        goal: "session A",
        workspace_root: ws,
      });
      await sm.stopAsync(sessionA);
      const { session: sessionB } = await sm.start({
        platform: "android",
        goal: "session B",
        workspace_root: ws,
      });

      // Passing stale token sessionA MUST NOT close active sessionB
      const stoppedStale = await sm.stopAsync(sessionA);
      expect(stoppedStale).toBe(false);
      expect(sm.getActive()).toBe(sessionB);

      // Swap active session right before executeLanding invokes stopAsync(oldSession)
      const landingServer = new TeaServer({
        sessions: new SessionManager(() => makeStubProvider()),
      });
      try {
        const oldSession = await landingServer.sessions.start({
          platform: "android",
          goal: "old session",
          workspace_root: ws,
        });
        let replacementSession: typeof oldSession.session | null = null;
        const origFlush = oldSession.session.runDir.flush.bind(oldSession.session.runDir);
        vi.spyOn(oldSession.session.runDir, "flush").mockImplementationOnce(async () => {
          await origFlush();
          const replaced = await landingServer.sessions.start({
            platform: "android",
            goal: "replacement session",
            workspace_root: ws,
          });
          replacementSession = replaced.session;
        });
        await executeLanding(landingServer, { reason: "completed", note: "done" });
        const survivor = landingServer.sessions.getActive();
        expect(replacementSession).not.toBeNull();
        expect(survivor).toBe(replacementSession);
        expect(survivor).not.toBe(oldSession.session);
      } finally {
        await landingServer.dispose();
      }
    } finally {
      await server.dispose();
    }
  });

  it("P0-7: executePreflight rolls back active session and runDir when post-start step throws", async () => {
    const ws = makeTempDir("tea-reg-p07-");
    const server = new TeaServer({ sessions: new SessionManager(() => makeStubProvider()) });
    try {
      vi.spyOn(server, "getJevConfigStatus").mockImplementationOnce(() => {
        throw new Error("post-start boom");
      });
      await expect(
        executePreflight(server, {
          platform: "android",
          goal: "rollback check",
          workspace_root: ws,
        }),
      ).resolves.toMatchObject({ isError: true });
      expect(server.sessions.getActive()).toBeNull();
      const runsDir = path.join(ws, "runs");
      const remaining = fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : [];
      expect(remaining).toEqual([]);
    } finally {
      await server.dispose();
    }
  });

  it("P0-8: usbmuxd forwarder survives post-listen server error and closes sockets bidirectionally", async () => {
    const sockDir = makeTempDir("tea-reg-p08-");
    const muxSockPath = path.join(sockDir, "usbmuxd.sock");
    let muxPeerClosed = false;
    let promotedMuxSock: net.Socket | null = null;

    const mockMux = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("close", () => {
        if (sock === promotedMuxSock) muxPeerClosed = true;
      });
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 16) {
          const len = buf.readUInt32LE(0);
          if (buf.length < len) return;
          const tag = buf.readUInt32LE(12);
          const xml = buf.subarray(16, len).toString("utf8");
          buf = buf.subarray(len);
          const req = parsePlistXml(xml) as Record<string, unknown>;
          if (req.MessageType === "ListDevices") {
            sock.write(
              encodeUsbmuxPacket(
                tag,
                serializePlistXml({
                  DeviceList: [
                    {
                      DeviceID: 7,
                      MessageType: "Attached",
                      Properties: {
                        DeviceID: 7,
                        SerialNumber: "000080300000000000000007",
                        ConnectionType: "USB",
                      },
                    },
                  ],
                }),
              ),
            );
          } else if (req.MessageType === "Connect") {
            sock.removeListener("data", onData);
            promotedMuxSock = sock;
            sock.write(
              encodeUsbmuxPacket(tag, serializePlistXml({ MessageType: "Result", Number: 0 })),
            );
          }
        }
      };
      sock.on("data", onData);
    });
    await new Promise<void>((resolve) => mockMux.listen(muxSockPath, resolve));

    const origCreateServer = net.createServer.bind(net);
    let forwarderServer: net.Server | null = null;
    vi.spyOn(net, "createServer").mockImplementation((...args: Parameters<typeof net.createServer>) => {
      const srv = origCreateServer(...args);
      forwarderServer = srv;
      return srv;
    });

    const serverErrors: Error[] = [];
    const forwarder = await new UsbmuxForwarder().start("00008030-0000000000000007", 18888, {
      socketPath: muxSockPath,
      onConnectionError: (err) => serverErrors.push(err),
    });

    try {
      expect(forwarderServer).not.toBeNull();
      (forwarderServer as unknown as net.Server).emit("error", new Error("EMFILE post-listen"));
      expect(serverErrors).toHaveLength(1);
      expect(serverErrors[0]?.message).toContain("EMFILE post-listen");

      // Open client socket, verify closing client closes upstream mux socket
      const client = net.createConnection({ host: "127.0.0.1", port: forwarder.localPort });
      await new Promise<void>((resolve, reject) => {
        client.once("connect", () => resolve());
        client.once("error", reject);
      });
      await new Promise((r) => setTimeout(r, 40));
      client.destroy();
      const deadline = Date.now() + 2_000;
      while (!muxPeerClosed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(muxPeerClosed).toBe(true);
    } finally {
      await forwarder.close();
      await new Promise<void>((resolve) => mockMux.close(() => resolve()));
    }
  });

  it("P1 core SSoT, Map exact app_id & inline code, plist security, and live IosProvider.deviceEpochMs", async () => {
    // 1. failure.ts prototype-safe ReadonlyMap lookup
    expect(isFailureCode("toString")).toBe(false);
    expect(FAILURE_CODES).toContain("signing_profile_invalid");
    const toStringErr = TeaError.fromCode("toString", "weird code");
    expect(toStringErr.code).toBe("command_failed");
    const detail = errorDetail({ code: "toString", message: "raw" }, "click");
    expect(detail).not.toContain("next: undefined");
    expect(failureSummary("toString", "fallback")).toBe("fallback");

    // 2. formatZodError handles Zod v4 int / tuple unions
    const intOrTuple = z.union([z.number().int(), z.tuple([z.string(), z.number()])]);
    const badTuple = ["ok", "bad"];
    const tupleRes = intOrTuple.safeParse(badTuple);
    expect(tupleRes.success).toBe(false);
    if (!tupleRes.success) {
      const msg = formatZodError(badTuple, tupleRes.error, "demo");
      expect(msg).not.toBe("Invalid input");
      expect(msg).toMatch(/\[1\]|number/i);
    }
    const badInt = 1.5;
    const intRes = intOrTuple.safeParse(badInt);
    expect(intRes.success).toBe(false);
    if (!intRes.success) {
      const msg = formatZodError(badInt, intRes.error, "demo");
      expect(msg).not.toBe("Invalid input");
      expect(msg).toMatch(/int|whole|integer/i);
    }

    // 3. map/cache.ts async exact app_id match (com.acme.app MUST NOT match com.acme.app.pro or .beta)
    const ws = makeTempDir("tea-reg-map-");
    const writeProj = async (dir: string, name: string, appId: string) => {
      const p = path.join(ws, "projects", dir);
      await fsp.mkdir(path.join(p, "pages"), { recursive: true });
      await fsp.writeFile(
        path.join(p, "index.md"),
        `---\nname: ${name}\napp_id: ${appId}\n---\n# ${name}\n- [[pages/home]]\n`,
      );
      await fsp.writeFile(
        path.join(p, "pages/home.md"),
        "---\nupdated_at: 2026-12-01\nsource_run: runs/2026-12-01-abcdef1234\n---\n# Home\n",
      );
    };
    await writeProj("acme-base-android", "Acme", "com.acme.app");
    await writeProj("acme-pro-android", "Acme Pro", "com.acme.app.pro");
    const cache = new MapCache();
    const betaOv = await handleMapOverview(
      cache,
      { workspaceRoot: ws },
      { activePlatform: "android", currentForeground: "com.acme.app.beta/.MainActivity" },
    );
    expect(betaOv).toMatchObject({ initialized: true, multiple: true });
    const proOv = await handleMapOverview(
      cache,
      { workspaceRoot: ws },
      { activePlatform: "android", currentForeground: "com.acme.app.pro/.MainActivity" },
    );
    expect(proOv).toMatchObject({ initialized: true, project: "acme-pro-android", app_id: "com.acme.app.pro" });

    // 4. map/parser.ts inline `<div>` does not suppress headings or wikilinks
    const parsedDoc = parseMarkdownDoc(
      "pages/inline.md",
      [
        "---",
        "updated_at: 2026-12-01",
        "source_run: runs/2026-12-01-abcdef1234",
        "---",
        "# Inline",
        "Use `<div>` literally here.",
        "## Navigation",
        "- [[pages/Target]]：go",
      ].join("\n"),
    );
    expect(parsedDoc.links.map((l) => l.rawTarget)).toContain("pages/Target");

    // 5. plist.ts single-pass entity decode + null-prototype dict + bounds-checked codepoint
    const plistObj = parsePlistXml(
      `<plist version="1.0"><dict><key>Esc</key><string>&#38;lt;</string><key>__proto__</key><string>safe</string></dict></plist>`,
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(plistObj)).toBeNull();
    expect(plistObj.Esc).toBe("&lt;");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() =>
      parsePlistXml(`<plist version="1.0"><string>&#x110000;</string></plist>`),
    ).toThrow();

    // 6. IosProvider.deviceEpochMs queries live /ping instead of returning frozen startup cache
    let pingCalls = 0;
    let fakeNow = 1_000_000;
    const fakeConn: IosHostConnection = {
      serial: "ios-reg-1",
      port: 54321,
      scale: 3,
      widthPx: 1179,
      heightPx: 2556,
      deviceEpochMs: 1_700_000_000_000,
    };
    const adapter: IosHostAdapter<IosHostConnection> = {
      platform: "ios-simulator",
      platformLabel: "iOS Simulator",
      ipsPlatformCode: 7,
      nowMs: () => fakeNow,
      fetchImpl: async () => {
        pingCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            service: "tea-helper",
            now_epoch_ms: 1_700_000_000_000 + pingCalls * 10_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      async prepareHost() {
        return { connection: fakeConn, warnings: [] };
      },
      async disposeHost() {
        return;
      },
      async listRawApps() {
        return [];
      },
      async launchApp() {
        return;
      },
      resolveReportsDir() {
        return makeTempDir("tea-reg-ios-reports-");
      },
    };
    const ios = new IosProvider(adapter);
    await ios.prepare();
    const t1 = await ios.deviceEpochMs(fakeConn);
    expect(t1).toBe(1_700_000_000_000);
    fakeNow += 10_000;
    const t2 = await ios.deviceEpochMs(fakeConn);
    const t3 = await ios.deviceEpochMs(fakeConn);
    expect(pingCalls).toBeGreaterThanOrEqual(2);
    expect(t2).not.toBe(t1);
    expect(t3).toBeGreaterThan(t2 as number);
  });

  it("helper-http keeps timeout active through stalled text and binary response body reads", async () => {
    const stalledFetch: typeof globalThis.fetch = async (_input, init) => {
      const sig = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sig?.addEventListener(
            "abort",
            () => {
              controller.error(sig.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const t0 = Date.now();
    await expect(
      requestHelperTextWithResponse({
        baseUrl: "http://127.0.0.1:9",
        endpointPath: "/tree",
        body: null,
        budgetMs: 80,
        fetchImpl: stalledFetch,
      }),
    ).rejects.toMatchObject({ kind: "timeout", code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(1_000);

    const t1 = Date.now();
    await expect(
      requestHelperBinary({
        baseUrl: "http://127.0.0.1:9",
        endpointPath: "/screenshot",
        body: null,
        budgetMs: 80,
        fetchImpl: stalledFetch,
      }),
    ).rejects.toMatchObject({ kind: "timeout", code: "timeout" });
    expect(Date.now() - t1).toBeLessThan(1_000);
  });

  it("JevService TypeSafe provider forwards config.timeoutMs (> 10s) to TypeSafeClient", async () => {
    const png = createSolidPng(320, 320);
    const seenDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const spy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (typeof delay === "number") seenDelays.push(delay);
        return origSetTimeout(fn, delay, ...args);
      }) as typeof globalThis.setTimeout);

    try {
      const tsSvc = new JevService({
        provider: "typesafe",
        apiKey: "ts-test-key",
        baseUrl: "https://api.typesafe.ai/v1/",
        model: "jev-latest",
        timeoutMs: 45_000,
        longContext: true,
        fetch: async () =>
          new Response(
            JSON.stringify({
              model: "jev-latest",
              answers: {
                t_0_present: { type: "noul", noul: 0.9 },
                t_0_box: {
                  type: "box",
                  box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.7 },
                  confidence: null,
                },
              },
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      });

      const res = await tsSvc.locate({
        shot: { ref: "screen", bytes: png, width: 320, height: 320 },
        targets: { ok: { target: "OK" } },
      });
      expect(res.ok?.ok).toBe(true);
      expect(seenDelays).toContain(45_000);
      expect(seenDelays).not.toContain(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("sandbox UiTreeSnapshot.byRef returns null for non-string/non-@ input and omits undefined window id", async () => {
    const ws = makeTempDir("tea-reg-byref-");
    const server = new TeaServer({
      sessions: new SessionManager(() =>
        makeStubProvider({
          async tree() {
            return {
              tree: [
                "[1080x2400 rotation=0]",
                "[window type=app layer=1 bounds=[0,0][1080,2400] focused]",
                'd0 @abc123 Button text="OK" [0,0][100,100]',
              ].join("\n"),
            };
          },
        }),
      ),
    });
    try {
      await server.sessions.start({
        platform: "android",
        goal: "byRef and window id regression",
        workspace_root: ws,
      });
      const res = await server.repl.runCode({
        description: "check byRef null and window id omission",
        code: `
          const snap = await tea.uiTree();
          const win = snap.windows[0];
          inspect({
            byNull: snap.byRef(null),
            byUndef: snap.byRef(undefined),
            byBare: snap.byRef("abc123"),
            byHit: snap.byRef("@abc123")?.text ?? null,
            hasOwnId: Object.prototype.hasOwnProperty.call(win, "id"),
          });
        `,
      });
      expect(res.isError).not.toBe(true);
      const text = res.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      expect(text).toContain("byNull: null");
      expect(text).toContain("byUndef: null");
      expect(text).toContain("byBare: null");
      expect(text).toContain("byHit: 'OK'");
      expect(text).toContain("hasOwnId: false");
    } finally {
      await server.dispose();
    }
  });
});
