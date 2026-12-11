import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DevicectlClient, PhysicalIosDevice } from "../src/device/ios/device/devicectl.js";
import type { ResignedRunnerResult } from "../src/device/ios/device/resigner.js";
import {
  type HelperSetupDeps,
  runHelperSetup,
  setupAndroidHelper,
  setupIosDeviceHelper,
  setupIosSimulatorHelper,
} from "../src/device/setup.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Unified 3-platform helper setup engine (Scheme A)", () => {
  it("setupAndroidHelper handles fresh install, up-to-date skip, signature conflict guidance, and --force uninstall+reinstall", async () => {
    const tmp = makeTempDir("tea-setup-android-");
    const apkPath = path.join(tmp, "app-release.apk");
    fs.writeFileSync(apkPath, "apk-bytes");
    fs.writeFileSync(
      path.join(tmp, "output-metadata.json"),
      JSON.stringify({ elements: [{ versionCode: 100, versionName: "0.1.0" }] }),
    );

    const makeAndroidDeps = (opts: {
      installed: boolean;
      installedCode?: number;
      installedName?: string;
      installOutputs?: Array<{ success: boolean; output: string }>;
    }) => {
      const streamingCalls: Array<{ cmd: string; args: string[] }> = [];
      let installIdx = 0;
      const deps: Partial<HelperSetupDeps> = {
        resolveAdb: () => "adb",
        resolveApk: () => apkPath,
        cwd: () => tmp,
        execFile: async (_file, args) => {
          if (args[0] === "devices") {
            return { success: true, stdout: "List of devices attached\nSER1\tdevice\n", stderr: "" };
          }
          if (args.includes("pm") && args.includes("packages")) {
            return {
              success: true,
              stdout: opts.installed ? "package:dev.tea.androidhelper\n" : "",
              stderr: "",
            };
          }
          if (args.includes("dumpsys")) {
            return {
              success: true,
              stdout: `versionCode=${opts.installedCode ?? 100}\nversionName=${opts.installedName ?? "0.1.0"}\n`,
              stderr: "",
            };
          }
          return { success: true, stdout: "", stderr: "" };
        },
        runStreaming: async (cmd, args) => {
          streamingCalls.push({ cmd, args: [...args] });
          if (args.includes("uninstall")) {
            return { success: true, code: 0, output: "Success\n" };
          }
          const next = opts.installOutputs?.[installIdx] ?? { success: true, output: "Success\n" };
          installIdx += 1;
          return { success: next.success, code: next.success ? 0 : 1, output: next.output };
        },
      };
      return { deps, streamingCalls };
    };

    // 1. Fresh install
    const fresh = makeAndroidDeps({ installed: false });
    const freshRes = await setupAndroidHelper({ device: "SER1", log: () => {} }, fresh.deps);
    expect(freshRes.device).toBe("SER1");
    expect(fresh.streamingCalls).toEqual([
      { cmd: "adb", args: ["-s", "SER1", "install", "-r", "-t", "-g", apkPath] },
    ]);

    // 2. Same version already installed without --force -> skips install
    const same = makeAndroidDeps({ installed: true, installedCode: 100, installedName: "0.1.0" });
    const sameRes = await setupAndroidHelper({ device: "SER1", log: () => {} }, same.deps);
    expect(sameRes.summary).toContain("already up to date");
    expect(same.streamingCalls).toHaveLength(0);

    // 3. Signature conflict without --force -> actionable error recommending --force / uninstall
    const conflict = makeAndroidDeps({
      installed: true,
      installedCode: 90,
      installedName: "0.0.9",
      installOutputs: [
        { success: false, output: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]" },
      ],
    });
    await expect(
      setupAndroidHelper({ device: "SER1", log: () => {} }, conflict.deps),
    ).rejects.toThrow(/different signing key[\s\S]*--force/i);

    // 4. Signature conflict WITH --force -> auto-uninstall + fresh install
    const forced = makeAndroidDeps({
      installed: true,
      installedCode: 90,
      installedName: "0.0.9",
      installOutputs: [
        { success: false, output: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]" },
        { success: true, output: "Success\n" },
      ],
    });
    await setupAndroidHelper({ device: "SER1", force: true, log: () => {} }, forced.deps);
    expect(forced.streamingCalls).toEqual([
      { cmd: "adb", args: ["-s", "SER1", "install", "-r", "-t", "-g", apkPath] },
      { cmd: "adb", args: ["-s", "SER1", "uninstall", "dev.tea.androidhelper"] },
      { cmd: "adb", args: ["-s", "SER1", "install", "-t", "-g", apkPath] },
    ]);

    // 5. Explicit --apk NEVER skips install even when installed version matches localVer
    const explicitApk = makeAndroidDeps({ installed: true, installedCode: 100, installedName: "0.1.0" });
    await setupAndroidHelper({ device: "SER1", apkPath, log: () => {} }, explicitApk.deps);
    expect(explicitApk.streamingCalls).toEqual([
      { cmd: "adb", args: ["-s", "SER1", "install", "-r", "-t", "-g", apkPath] },
    ]);

    // 6. Missing output-metadata.json (localVer === null) NEVER skips install
    const noMetaDir = makeTempDir("tea-setup-android-nometa-");
    const noMetaApk = path.join(noMetaDir, "standalone.apk");
    fs.writeFileSync(noMetaApk, "apk-bytes");
    const noMeta = makeAndroidDeps({ installed: true, installedCode: 100, installedName: "0.1.0" });
    await setupAndroidHelper(
      { device: "SER1", log: () => {} },
      { ...noMeta.deps, resolveApk: () => noMetaApk },
    );
    expect(noMeta.streamingCalls).toEqual([
      { cmd: "adb", args: ["-s", "SER1", "install", "-r", "-t", "-g", noMetaApk] },
    ]);

    // 7. Unknown installedVer (dumpsys returns empty) NEVER skips install
    const unknownInstalled = makeAndroidDeps({ installed: true });
    const baseExec = unknownInstalled.deps.execFile!;
    await setupAndroidHelper(
      { device: "SER1", log: () => {} },
      {
        ...unknownInstalled.deps,
        execFile: async (file, args, opts) => {
          if (args.includes("dumpsys")) {
            return { success: true, stdout: "", stderr: "" };
          }
          return baseExec(file, args, opts);
        },
      },
    );
    expect(unknownInstalled.streamingCalls).toEqual([
      { cmd: "adb", args: ["-s", "SER1", "install", "-r", "-t", "-g", apkPath] },
    ]);
  });

  it("setupIosSimulatorHelper builds when uncached, pre-installs Host and Runner apps, and verifies container", async () => {
    const tmp = makeTempDir("tea-setup-sim-");
    const helperRoot = path.join(tmp, "apps", "ios-helper");
    const homeDir = path.join(tmp, "home");
    fs.mkdirSync(path.join(helperRoot, "Host"), { recursive: true });
    fs.mkdirSync(path.join(helperRoot, "Runner"), { recursive: true });
    fs.mkdirSync(path.join(helperRoot, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(helperRoot, "Host", "Info.plist"),
      `<plist><dict><key>CFBundleShortVersionString</key><string>0.1.0</string></dict></plist>`,
    );
    fs.writeFileSync(path.join(helperRoot, "Runner", "XCTestDriver.swift"), "let ok = true\n");
    fs.writeFileSync(path.join(helperRoot, "scripts", "build-simulator.sh"), "#!/usr/bin/env bash\n");

    const streamingCalls: Array<{ cmd: string; args: string[] }> = [];
    const bootedJson = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
          { udid: "SIM-1", name: "iPhone 17 Pro", state: "Booted", isAvailable: true },
        ],
      },
    });

    const deps: Partial<HelperSetupDeps> = {
      homeDir: () => homeDir,
      cwd: () => tmp,
      arch: () => "arm64",
      env: () => ({}),
      execFile: async (file, args) => {
        if (file === "xcodebuild" && args[0] === "-version") {
          return { success: true, stdout: "Xcode 26.0\nBuild version 17A400\n", stderr: "" };
        }
        if (file === "xcrun" && args[0] === "simctl" && args[1] === "list") {
          return { success: true, stdout: bootedJson, stderr: "" };
        }
        if (file === "xcrun" && args[0] === "simctl" && args[1] === "get_app_container") {
          return { success: true, stdout: "/path/to/Runner.app\n", stderr: "" };
        }
        return { success: false, stdout: "", stderr: `unexpected: ${file} ${args.join(" ")}` };
      },
      runStreaming: async (cmd, args, opts) => {
        streamingCalls.push({ cmd, args: [...args] });
        if (cmd === "bash" && args[0]?.endsWith("build-simulator.sh")) {
          const cacheDir = opts?.env?.TEA_IOS_HELPER_CACHE_DIR!;
          const simProd = path.join(cacheDir, "Build", "Products", "Debug-iphonesimulator");
          fs.mkdirSync(path.join(simProd, "TeaHelperHost.app"), { recursive: true });
          fs.mkdirSync(path.join(simProd, "TeaHelperUITests-Runner.app"), { recursive: true });
          fs.writeFileSync(path.join(cacheDir, "Build", "Products", "TeaHelper.xctestrun"), "plist");
        }
        return { success: true, code: 0, output: "ok\n" };
      },
    };

    const res = await setupIosSimulatorHelper({ helperDir: helperRoot, log: () => {} }, deps);
    expect(res.device).toBe("SIM-1");
    expect(streamingCalls.map((c) => c.cmd)).toEqual(["bash", "xcrun", "xcrun"]);
    expect(streamingCalls[0]!.args[0]).toMatch(/build-simulator\.sh$/);
    expect(streamingCalls[1]!.args.slice(0, 3)).toEqual(["simctl", "install", "SIM-1"]);
    expect(streamingCalls[1]!.args[3]).toMatch(/TeaHelperHost\.app$/);
    expect(streamingCalls[2]!.args.slice(0, 3)).toEqual(["simctl", "install", "SIM-1"]);
    expect(streamingCalls[2]!.args[3]).toMatch(/TeaHelperUITests-Runner\.app$/);

    // Cache hit without --force skips build-simulator.sh and still installs onto simulator
    streamingCalls.length = 0;
    await setupIosSimulatorHelper(
      { log: () => {} },
      { ...deps, env: () => ({ TEA_IOS_HELPER_DIR: helperRoot }) },
    );
    expect(streamingCalls.map((c) => c.cmd)).toEqual(["xcrun", "xcrun"]);

    // --force rebuilds via build-simulator.sh --force even when cache exists
    streamingCalls.length = 0;
    await setupIosSimulatorHelper(
      { force: true, log: () => {} },
      { ...deps, env: () => ({ TEA_IOS_HELPER_DIR: helperRoot }) },
    );
    expect(streamingCalls[0]!.cmd).toBe("bash");
    expect(streamingCalls[0]!.args).toContain("--force");
  });

  it("setupIosDeviceHelper resigns, installs, and rebuilds via build-device-unsigned.sh --force when --force is passed without explicit --ipa", async () => {
    const tmp = makeTempDir("tea-setup-dev-");
    const helperRoot = path.join(tmp, "apps", "ios-helper");
    const ipaPath = path.join(helperRoot, "build", "device", "TeaHelper-unsigned-arm64.ipa");
    const signedAppPath = path.join(tmp, "resigned", "TeaHelperUITests-Runner.app");
    fs.mkdirSync(path.dirname(ipaPath), { recursive: true });
    fs.mkdirSync(path.join(helperRoot, "scripts"), { recursive: true });
    fs.mkdirSync(signedAppPath, { recursive: true });
    fs.writeFileSync(ipaPath, "IPA");
    fs.writeFileSync(path.join(helperRoot, "scripts", "build-simulator.sh"), "#!/usr/bin/env bash\n");
    fs.writeFileSync(
      path.join(helperRoot, "scripts", "build-device-unsigned.sh"),
      "#!/usr/bin/env bash\n",
    );

    const device: PhysicalIosDevice = {
      identifier: "CORE-1",
      udid: "00008130-0011223344556677",
      name: "Test iPhone",
      osVersion: "26.0",
      osMajorVersion: 26,
      tunnelState: "connected",
      pairingState: "paired",
      developerModeStatus: "enabled",
      ddiServicesAvailable: true,
      transportType: "wired",
    };

    const makeResigned = (reusedCache: boolean): ResignedRunnerResult => ({
      signedAppPath,
      runnerBundleId: "com.acme.tea-helper.xctrunner",
      helperBundleIds: ["com.acme.tea-helper.xctrunner"],
      cacheKey: "abc123",
      reusedCache,
      ipaSha256: "deadbeef",
      profile: {
        name: "Acme Dev",
        uuid: "1111-2222",
        teamId: "TEAM1",
        appIdPrefix: "TEAM1",
        bundlePattern: "com.acme.*",
        provisionedDevices: [device.udid],
        provisionsAllDevices: false,
        developerCertSha1s: ["AA"],
        getTaskAllow: true,
        expirationEpochMs: Date.now() + 86_400_000,
        filePath: "/tmp/dev.mobileprovision",
        rawEntitlements: {},
      },
      certSha1: "AA",
      certName: "Apple Development: Dev",
      discoverySource: "auto-scanned",
      scannedDirectories: [],
      totalCandidateFiles: 1,
      skippedProfiles: {
        expired: 0,
        udidMismatch: 0,
        noMatchingCert: 0,
        appStoreOrNoDevices: 0,
        parseFailed: 0,
        duplicateUuid: 0,
      },
      applicationIdentifier: "TEAM1.com.acme.tea-helper.xctrunner",
    });

    const installApp = vi.fn(async () => {});
    const hasInstalledApp = vi.fn(async () => false);
    const streamingCalls: Array<{ cmd: string; args: string[] }> = [];
    const runStreaming = vi.fn(async (cmd: string, args: readonly string[]) => {
      streamingCalls.push({ cmd, args: [...args] });
      return { success: true, code: 0, output: "ok\n" };
    });
    const devicectl = {
      listDevices: vi.fn(async () => [device]),
      getLockState: vi.fn(async () => ({ passcodeRequired: false, unlockedSinceBoot: true })),
      hasInstalledApp,
      installApp,
    } as unknown as DevicectlClient;

    // 1. Fresh resign -> installs via devicectl (does not rebuild existing .ipa without --force)
    const res1 = await runHelperSetup(
      { platform: "ios-device", log: () => {} },
      {
        cwd: () => tmp,
        homeDir: () => path.join(tmp, "home"),
        env: () => ({}),
        devicectl,
        runStreaming,
        resignRunner: vi.fn(async () => makeResigned(false)),
      },
    );
    expect(res1.device).toBe(device.udid);
    expect(streamingCalls).toHaveLength(0);
    expect(installApp).toHaveBeenCalledTimes(1);
    expect(installApp).toHaveBeenCalledWith("CORE-1", signedAppPath);

    // 2. Cache hit + already installed -> skips installApp
    installApp.mockClear();
    hasInstalledApp.mockResolvedValue(true);
    await setupIosDeviceHelper(
      { log: () => {} },
      {
        cwd: () => tmp,
        homeDir: () => path.join(tmp, "home"),
        env: () => ({}),
        devicectl,
        runStreaming,
        resignRunner: vi.fn(async () => makeResigned(true)),
      },
    );
    expect(installApp).not.toHaveBeenCalled();

    // 3. --force without explicit --ipa / TEA_IOS_HELPER_IPA rebuilds via build-device-unsigned.sh --force even when .ipa already exists
    streamingCalls.length = 0;
    installApp.mockClear();
    await setupIosDeviceHelper(
      { force: true, log: () => {} },
      {
        cwd: () => tmp,
        homeDir: () => path.join(tmp, "home"),
        env: () => ({}),
        devicectl,
        runStreaming,
        resignRunner: vi.fn(async () => makeResigned(false)),
      },
    );
    expect(streamingCalls).toEqual([
      {
        cmd: "bash",
        args: [path.join(helperRoot, "scripts", "build-device-unsigned.sh"), "--force"],
      },
    ]);
    expect(installApp).toHaveBeenCalledTimes(1);

    // 4. --force WITH explicit --ipa skips build-device-unsigned.sh and still forces resign + install
    streamingCalls.length = 0;
    installApp.mockClear();
    const explicitIpa = path.join(tmp, "custom.ipa");
    fs.writeFileSync(explicitIpa, "CUSTOM-IPA");
    await setupIosDeviceHelper(
      { force: true, ipaPath: explicitIpa, log: () => {} },
      {
        cwd: () => tmp,
        homeDir: () => path.join(tmp, "home"),
        env: () => ({}),
        devicectl,
        runStreaming,
        resignRunner: vi.fn(async () => makeResigned(false)),
      },
    );
    expect(streamingCalls).toHaveLength(0);
    expect(installApp).toHaveBeenCalledTimes(1);
  });

  it("skills/tea/scripts/setup-helper.mjs supports --help, --flag=value, strict --mcp-dist, and rejects invalid --platform", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const scriptPath = path.resolve(here, "..", "..", "skills", "tea", "scripts", "setup-helper.mjs");
    const helpOut = execFileSync(process.execPath, [scriptPath, "--help"], { encoding: "utf8" });
    expect(helpOut).toContain("-p, --platform <name>");
    expect(helpOut).toContain("-f, --force");

    // Invalid --platform fails non-zero
    let failedInvalidPlatform = false;
    try {
      execFileSync(process.execPath, [scriptPath, "--platform=bogus"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      failedInvalidPlatform = true;
      const stderr = String((err as { stderr?: unknown }).stderr ?? "");
      expect(stderr).toContain("--platform must be one of");
    }
    expect(failedInvalidPlatform).toBe(true);

    // Explicit invalid --mcp-dist fails fast without silently falling back to repo dist
    let failedBadDist = false;
    try {
      execFileSync(
        process.execPath,
        [scriptPath, "--platform=android", "--mcp-dist=/nonexistent/tea-dist-path"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (err) {
      failedBadDist = true;
      const stderr = String((err as { stderr?: unknown }).stderr ?? "");
      expect(stderr).toContain("--mcp-dist points to");
    }
    expect(failedBadDist).toBe(true);
  });
});
