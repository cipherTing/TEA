import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createScopedTimeout, currentAbortSignal } from "../abort.js";
import { TeaError } from "../errors.js";
import { apkVersionInfo, resolveAdb, resolveApk } from "./android-config.js";
import {
  HELPER_PKG,
  isAndroidApkVersionMismatch,
  parseAdbDevicesList,
  parseDumpsysPackageVersion,
  selectAndroidDevice,
} from "./android.js";
import {
  UNSIGNED_IPA_FILENAME,
  assertPhysicalDeviceReady,
  locateUnsignedDeviceIpa,
  parseBootedSimulators,
  selectBootedSimulator,
  selectPhysicalDevice,
} from "./ios/index.js";
import { DevicectlClient } from "./ios/device/devicectl.js";
import { ensureResignedDeviceRunner } from "./ios/device/resigner.js";
import {
  downloadAndExtractSimulatorRelease,
  extractBundledSimulatorZip,
  resolveBundledSimulatorZip,
  resolvePrebuiltSimulatorReleaseDir,
} from "./ios/release-assets.js";
import {
  SIMULATOR_RUNNER_BUNDLE_ID,
  type SimulatorBuildDeps,
  resolveHelperRootDir,
  resolveSimulatorCacheDir,
} from "./ios/simulator-build.js";
import {
  type ExecFileFn,
  type FsOps,
  type SpawnedProcess,
  asTextOutput,
  defaultExecFile,
  execFailureDetail,
  terminateRunner,
} from "./process.js";
import { DeviceError, type TargetPlatform } from "./types.js";

const DEFAULT_STREAMING_TIMEOUT_MS = 10 * 60_000;

interface SimulatorProductDir {
  cacheDir: string;
  productsDir: string;
}

export interface HelperSetupOptions {
  platform: TargetPlatform;
  device?: string | null;
  force?: boolean;
  fromRelease?: boolean;
  apkPath?: string | null;
  ipaPath?: string | null;
  profilePath?: string | null;
  helperDir?: string | null;
  log?: (line: string) => void;
}

export interface HelperSetupResult {
  platform: TargetPlatform;
  device: string;
  summary: string;
  steps: string[];
}

interface StreamingCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface StreamingCommandResult {
  success: boolean;
  code: number | null;
  output: string;
}

export interface HelperSetupDeps extends FsOps {
  execFile: ExecFileFn;
  runStreaming: (
    command: string,
    args: readonly string[],
    opts?: StreamingCommandOptions,
  ) => Promise<StreamingCommandResult>;
  devicectl: DevicectlClient;
  resignRunner: typeof ensureResignedDeviceRunner;
  downloadSimulatorRelease: typeof downloadAndExtractSimulatorRelease;
  extractBundledSimulatorZip: typeof extractBundledSimulatorZip;
  resolveBundledSimulatorZip: () => string | null;
  fetch?: typeof globalThis.fetch;
  exists: (filePath: string) => boolean;
  homeDir: () => string;
  cwd: () => string;
  arch: () => string;
  env: () => NodeJS.ProcessEnv;
  resolveAdb: () => string;
  resolveApk: (opts?: { cwd?: string }) => string | null;
  apkVersionInfo: typeof apkVersionInfo;
}

function defaultRunStreaming(
  command: string,
  args: readonly string[],
  opts?: StreamingCommandOptions,
): Promise<StreamingCommandResult> {
  const extSignal = opts?.signal ?? currentAbortSignal();
  if (extSignal?.aborted) {
    return Promise.reject(TeaError.cancelled(`Command ${command} cancelled.`));
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_STREAMING_TIMEOUT_MS;
  const scoped = createScopedTimeout(timeoutMs, extSignal);

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, [...args], {
      cwd: opts?.cwd,
      env: opts?.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const onData = (chunk: Buffer, target: NodeJS.WriteStream) => {
      target.write(chunk);
      output = (output + chunk.toString("utf8")).slice(-16_000);
    };
    const cleanup = () => {
      scoped.signal.removeEventListener("abort", onAbort);
      scoped.dispose();
    };
    const finishResolve = (res: StreamingCommandResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      void terminateRunner(child as unknown as SpawnedProcess);
      if (scoped.timedOut()) {
        finishReject(TeaError.timeout(`Command ${command} timed out after ${timeoutMs}ms.`));
      } else {
        finishReject(TeaError.cancelled(`Command ${command} cancelled.`));
      }
    };

    scoped.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => onData(chunk, process.stdout));
    child.stderr?.on("data", (chunk: Buffer) => onData(chunk, process.stderr));
    child.once("error", finishReject);
    child.once("close", (code) => finishResolve({ success: code === 0, code, output }));
  });
}

function createDefaultSetupDeps(): HelperSetupDeps {
  return {
    execFile: defaultExecFile,
    runStreaming: defaultRunStreaming,
    devicectl: new DevicectlClient(),
    resignRunner: ensureResignedDeviceRunner,
    downloadSimulatorRelease: downloadAndExtractSimulatorRelease,
    extractBundledSimulatorZip,
    resolveBundledSimulatorZip: () => resolveBundledSimulatorZip(),
    readDir: (dirPath) => fsp.readdir(dirPath),
    readFile: (filePath, encoding) =>
      encoding ? fsp.readFile(filePath, encoding) : fsp.readFile(filePath),
    stat: (filePath) => fsp.stat(filePath),
    exists: (filePath) => existsSync(filePath),
    homeDir: () => os.homedir(),
    cwd: () => process.cwd(),
    arch: () => process.arch,
    env: () => process.env,
    resolveAdb,
    resolveApk,
    apkVersionInfo,
  };
}

function createLogger(customLog?: (line: string) => void): {
  log: (msg: string) => void;
  steps: string[];
} {
  const steps: string[] = [];
  const sink = customLog ?? ((line: string) => console.log(line));
  return {
    steps,
    log: (msg: string) => {
      steps.push(msg);
      sink(msg);
    },
  };
}

export async function setupAndroidHelper(
  opts: Omit<HelperSetupOptions, "platform">,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  const deps = { ...createDefaultSetupDeps(), ...depOverrides };
  const { log, steps } = createLogger(opts.log);
  const adb = deps.resolveAdb();

  log(`[1/4] Checking online Android devices via ${adb}...`);
  const devicesRes = await deps.execFile(adb, ["devices"], { timeout: 15_000 });
  if (!devicesRes.success) {
    throw DeviceError.unreachable(
      `Failed to list Android devices: ${execFailureDetail(devicesRes, "adb devices failed")}`,
    );
  }
  const serial = selectAndroidDevice(
    parseAdbDevicesList(asTextOutput(devicesRes.stdout)),
    opts.device,
    "Pass --device <serial>",
  );
  log(`      Selected device: ${serial}`);

  log(`[2/4] Locating Android helper APK...`);
  let apk: string | null = null;
  if (opts.apkPath?.trim()) {
    const resolvedExplicit = path.resolve(opts.apkPath.trim());
    if (!deps.exists(resolvedExplicit)) {
      throw DeviceError.command(`Specified APK not found: ${resolvedExplicit}`);
    }
    apk = resolvedExplicit;
  } else {
    apk = deps.resolveApk({ cwd: deps.cwd() });
  }
  if (!apk) {
    throw DeviceError.command(
      "Android helper APK not found. Pass --apk <path>, set TEA_HELPER_APK, build apps/android-helper, or reinstall tea-mcp.",
    );
  }
  const localVer = deps.apkVersionInfo(apk);
  log(
    `      APK: ${apk}${localVer ? ` (versionName=${localVer.versionName ?? "?"}, versionCode=${localVer.versionCode ?? "?"})` : ""}`,
  );

  log(`[3/4] Checking installed helper on ${serial}...`);
  const pkgOut = await deps.execFile(
    adb,
    ["-s", serial, "shell", "pm", "list", "packages", HELPER_PKG],
    { timeout: 15_000 },
  );
  if (!pkgOut.success) {
    throw DeviceError.unreachable(
      `Failed to inspect installed packages on ${serial}: ${execFailureDetail(pkgOut, "pm list packages failed")}`,
    );
  }
  const installed = asTextOutput(pkgOut.stdout).includes(HELPER_PKG);
  let installedVer = null;
  if (installed) {
    const dumpOut = await deps.execFile(
      adb,
      ["-s", serial, "shell", "dumpsys", "package", HELPER_PKG],
      { timeout: 15_000 },
    );
    if (dumpOut.success) installedVer = parseDumpsysPackageVersion(asTextOutput(dumpOut.stdout));
  }

  const explicitApk = Boolean(opts.apkPath?.trim());
  const versionsComparable =
    installedVer !== null &&
    localVer !== null &&
    ((installedVer.versionCode !== null && localVer.versionCode !== null) ||
      (installedVer.versionName !== null && localVer.versionName !== null));
  if (
    installed &&
    !explicitApk &&
    versionsComparable &&
    !isAndroidApkVersionMismatch(installedVer, localVer) &&
    !opts.force
  ) {
    log(
      `[4/4] Helper ${HELPER_PKG} is already installed and up to date on ${serial}. Pass --force to reinstall.`,
    );
    return {
      platform: "android",
      device: serial,
      summary: `Android helper ${HELPER_PKG} is ready on ${serial} (already up to date).`,
      steps,
    };
  }

  log(`[4/4] Installing ${HELPER_PKG} onto ${serial}...`);
  let installRes = await deps.runStreaming(adb, ["-s", serial, "install", "-r", "-t", "-g", apk]);
  if (!installRes.success) {
    const combined = installRes.output.trim();
    const isSigMismatch = combined.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE");
    const isDowngrade = combined.includes("INSTALL_FAILED_VERSION_DOWNGRADE");
    if ((isSigMismatch || isDowngrade) && opts.force) {
      log(
        `      Existing ${HELPER_PKG} conflicts (${isSigMismatch ? "signature mismatch" : "version downgrade"}); uninstalling because --force was passed...`,
      );
      const uninstallRes = await deps.runStreaming(adb, ["-s", serial, "uninstall", HELPER_PKG]);
      if (!uninstallRes.success) {
        throw DeviceError.command(
          `Failed to uninstall existing ${HELPER_PKG} on ${serial}: ${uninstallRes.output.trim() || "unknown error"}`,
        );
      }
      installRes = await deps.runStreaming(adb, ["-s", serial, "install", "-t", "-g", apk]);
    }
    if (!installRes.success) {
      const retryOutput = installRes.output.trim();
      if (retryOutput.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE")) {
        throw DeviceError.command(
          `Helper installation failed because the existing ${HELPER_PKG} on device ${serial} was signed with a different signing key. Re-run with --force (or run \`${adb} -s ${serial} uninstall ${HELPER_PKG}\`) once, then retry.`,
        );
      }
      if (retryOutput.includes("INSTALL_FAILED_VERSION_DOWNGRADE")) {
        throw DeviceError.command(
          `Helper installation failed because a newer helper version is already installed on device ${serial}. Upgrade tea-mcp or re-run with --force (or run \`${adb} -s ${serial} uninstall ${HELPER_PKG}\`), then retry.`,
        );
      }
      throw DeviceError.command(`Helper installation failed: ${retryOutput || "unknown error"}`);
    }
  }

  log(`Done! Android helper ${HELPER_PKG} is installed on ${serial}. You can now run preflight.`);
  return {
    platform: "android",
    device: serial,
    summary: `Android helper ${HELPER_PKG} installed on ${serial}.`,
    steps,
  };
}

async function findSimulatorRunnerApp(
  deps: Pick<FsOps, "readDir">,
  productsDir: string,
): Promise<string | null> {
  const entries = await deps.readDir(productsDir).catch(() => null);
  if (!entries) return null;

  const subdirs = Array.from(
    new Set([
      "Release-iphonesimulator",
      "Debug-iphonesimulator",
      ...entries.filter((name) => name.endsWith("-iphonesimulator")),
    ]),
  );
  for (const sub of subdirs) {
    const subPath = path.join(productsDir, sub);
    const subEntries = await deps.readDir(subPath).catch(() => null);
    if (subEntries?.includes("TeaHelperUITests-Runner.app")) {
      return path.join(subPath, "TeaHelperUITests-Runner.app");
    }
  }
  return null;
}

export async function setupIosSimulatorHelper(
  opts: Omit<HelperSetupOptions, "platform">,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  const deps = { ...createDefaultSetupDeps(), ...depOverrides };
  const { log, steps } = createLogger(opts.log);
  const env = deps.env();

  log("[1/4] Checking booted iOS Simulators...");
  const listOut = await deps.execFile("xcrun", ["simctl", "list", "devices", "booted", "--json"], {
    timeout: 15_000,
  });
  if (!listOut.success) {
    throw DeviceError.unreachable(
      `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
    );
  }
  const selected = selectBootedSimulator(
    parseBootedSimulators(asTextOutput(listOut.stdout)),
    opts.device,
    "Pass --device <UDID>",
  );
  log(`      Selected simulator: ${selected.name} (${selected.udid})`);

  const buildDeps: SimulatorBuildDeps = {
    execFile: deps.execFile,
    readDir: deps.readDir,
    readFile: deps.readFile,
    stat: deps.stat,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    arch: deps.arch,
    env: () => env,
    ...(opts.helperDir?.trim()
      ? { helperRootDir: () => path.resolve(opts.helperDir?.trim() ?? "") }
      : {}),
  };

  log("[2/4] Locating iOS Simulator helper bundle...");
  const explicitCacheDir = env.TEA_IOS_HELPER_CACHE_DIR?.trim() || null;
  let ready: SimulatorProductDir | null = null;
  if (explicitCacheDir && !opts.force) {
    const productsDir = path.join(explicitCacheDir, "Build", "Products");
    const cachedRunner = await findSimulatorRunnerApp(deps, productsDir);
    if (cachedRunner) {
      ready = { cacheDir: explicitCacheDir, productsDir };
      log(`      Using cached build: ${cachedRunner}`);
    }
  }

  if (!ready) {
    const explicitReleaseRequested = Boolean(opts.fromRelease || env.TEA_RELEASE_BASE_URL?.trim());
    const explicitLocalSourceRequested = Boolean(
      opts.helperDir?.trim() || env.TEA_IOS_HELPER_DIR?.trim(),
    );
    const localHelperRoot = explicitReleaseRequested
      ? null
      : await resolveHelperRootDir(buildDeps).catch(() => null);
    const usePrebuiltFlow =
      explicitReleaseRequested || (!explicitLocalSourceRequested && localHelperRoot === null);

    if (usePrebuiltFlow) {
      const releaseDir = explicitCacheDir ?? resolvePrebuiltSimulatorReleaseDir(deps.homeDir());
      const releaseProductsDir = path.join(releaseDir, "Build", "Products");
      const cachedReleaseRunner = opts.force
        ? null
        : await findSimulatorRunnerApp(deps, releaseProductsDir);
      if (cachedReleaseRunner) {
        ready = {
          cacheDir: releaseDir,
          productsDir: releaseProductsDir,
        };
        log(`      Using cached prebuilt simulator helper: ${cachedReleaseRunner}`);
      } else {
        const bundledZip = explicitReleaseRequested ? null : deps.resolveBundledSimulatorZip();
        if (bundledZip) {
          const extracted = await deps.extractBundledSimulatorZip({
            zipPath: bundledZip,
            homeDir: deps.homeDir(),
            targetDir: releaseDir,
            execFile: deps.execFile,
            log: (line) => log(`      ${line}`),
          });
          ready = { cacheDir: extracted.cacheDir, productsDir: extracted.productsDir };
        } else {
          const downloaded = await deps.downloadSimulatorRelease({
            homeDir: deps.homeDir(),
            targetDir: releaseDir,
            env,
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            log: (line) => log(`      ${line}`),
          });
          ready = { cacheDir: downloaded.cacheDir, productsDir: downloaded.productsDir };
        }
      }
    } else {
      const helperRoot = localHelperRoot ?? (await resolveHelperRootDir(buildDeps));
      const cacheDir = await resolveSimulatorCacheDir(buildDeps, helperRoot);
      const productsDir = path.join(cacheDir, "Build", "Products");
      const cachedLocalRunner = opts.force ? null : await findSimulatorRunnerApp(deps, productsDir);
      if (cachedLocalRunner) {
        ready = { cacheDir, productsDir };
        log(`      Using cached local build: ${cachedLocalRunner}`);
      } else {
        const buildScript = path.join(helperRoot, "scripts", "build-simulator.sh");
        const scriptStat = await deps.stat(buildScript).catch(() => null);
        if (!scriptStat?.isFile()) {
          throw DeviceError.command(`Missing iOS Simulator helper build script at ${buildScript}.`);
        }

        log(`      Building TeaHelperUITests -> ${cacheDir} (streaming xcodebuild output)...`);
        const buildRes = await deps.runStreaming(
          "bash",
          opts.force ? [buildScript, "--force"] : [buildScript],
          { cwd: helperRoot, env: { ...env, TEA_IOS_HELPER_CACHE_DIR: cacheDir } },
        );
        if (!buildRes.success) {
          throw DeviceError.command(
            `Failed to build iOS Simulator helper (exit=${String(buildRes.code)}). Inspect the xcodebuild output above.`,
          );
        }
        const builtRunner = await findSimulatorRunnerApp(deps, productsDir);
        if (!builtRunner) {
          throw DeviceError.command(
            `iOS Simulator helper build succeeded but TeaHelperUITests-Runner.app was not found under ${productsDir}.`,
          );
        }
        ready = { cacheDir, productsDir };
      }
    }
  }

  log(`[3/4] Installing helper bundle onto simulator "${selected.name}" (${selected.udid})...`);
  const runnerAppPath = await findSimulatorRunnerApp(deps, ready.productsDir);
  if (!runnerAppPath) {
    throw DeviceError.command(
      `Built simulator products under ${ready.productsDir} are missing TeaHelperUITests-Runner.app. Re-run with --force.`,
    );
  }
  log(`      Installing ${SIMULATOR_RUNNER_BUNDLE_ID} (${path.basename(runnerAppPath)})...`);
  const runnerInstall = await deps.runStreaming("xcrun", [
    "simctl",
    "install",
    selected.udid,
    runnerAppPath,
  ]);
  if (!runnerInstall.success) {
    throw DeviceError.command(
      `Failed to install ${path.basename(runnerAppPath)} onto simulator ${selected.udid}: ${runnerInstall.output.trim() || "simctl install failed"}`,
    );
  }

  log(`[4/4] Verifying runner installation on ${selected.udid}...`);
  const verifyOut = await deps.execFile(
    "xcrun",
    ["simctl", "get_app_container", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID, "app"],
    { timeout: 10_000 },
  );
  if (!verifyOut.success) {
    throw DeviceError.command(
      `Verification failed: ${SIMULATOR_RUNNER_BUNDLE_ID} was not found on simulator ${selected.udid} after installation.`,
    );
  }

  log(
    `Done! iOS Simulator helper is ready and installed on "${selected.name}" (${selected.udid}). You can now run preflight.`,
  );
  return {
    platform: "ios-simulator",
    device: selected.udid,
    summary: `iOS Simulator helper installed on "${selected.name}" (${selected.udid}).`,
    steps,
  };
}

export async function setupIosDeviceHelper(
  opts: Omit<HelperSetupOptions, "platform">,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  const deps = { ...createDefaultSetupDeps(), ...depOverrides };
  const { log, steps } = createLogger(opts.log);
  const env = deps.env();
  const homeDir = deps.homeDir();

  log("[1/5] Checking connected physical iOS devices via xcrun devicectl...");
  const selected = selectPhysicalDevice(
    await deps.devicectl.listDevices(),
    opts.device,
    "Pass --device <UDID>",
  );
  await assertPhysicalDeviceReady(deps.devicectl, selected);
  log(
    `      Selected device: ${selected.name} (udid=${selected.udid}, os=iOS ${selected.osVersion || selected.osMajorVersion})`,
  );

  log(`[2/5] Locating unsigned arm64 helper .ipa (${UNSIGNED_IPA_FILENAME})...`);
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(opts.ipaPath?.trim() ? { TEA_IOS_HELPER_IPA: path.resolve(opts.ipaPath.trim()) } : {}),
  };
  const explicitHelperRoot = opts.helperDir?.trim()
    ? path.resolve(opts.helperDir.trim())
    : undefined;
  const hasExplicitIpa = Boolean(opts.ipaPath?.trim() || env.TEA_IOS_HELPER_IPA?.trim());

  const locateIpa = () =>
    locateUnsignedDeviceIpa({
      env: effectiveEnv,
      homeDir,
      cwd: deps.cwd(),
      helperRootDir: explicitHelperRoot,
      readDir: deps.readDir,
      stat: deps.stat,
    });

  const buildUnsignedIpaFromSource = async (reasonMsg: string): Promise<boolean> => {
    const helperRoot = await resolveHelperRootDir({
      stat: deps.stat,
      cwd: deps.cwd,
      env: () => env,
      ...(explicitHelperRoot ? { helperRootDir: () => explicitHelperRoot } : {}),
    }).catch(() => null);
    if (!helperRoot) return false;
    const buildScript = path.join(helperRoot, "scripts", "build-device-unsigned.sh");
    if (!(await deps.stat(buildScript).catch(() => null))?.isFile()) return false;

    log(`      ${reasonMsg} (${buildScript}${opts.force ? " --force" : ""})...`);
    const buildRes = await deps.runStreaming(
      "bash",
      opts.force ? [buildScript, "--force"] : [buildScript],
      { cwd: helperRoot, env },
    );
    if (!buildRes.success) {
      throw DeviceError.command(
        `Failed to build unsigned arm64 device helper .ipa (exit=${String(buildRes.code)}). Inspect the xcodebuild output above.`,
      );
    }
    return true;
  };

  let rebuiltFromSource = false;
  if (opts.force && !hasExplicitIpa) {
    rebuiltFromSource = await buildUnsignedIpaFromSource("Rebuilding unsigned .ipa from source");
  }

  let found = await locateIpa();
  if (found.ipaPath === null && !found.explicitMissing && !rebuiltFromSource) {
    if (await buildUnsignedIpaFromSource("Unsigned .ipa not found locally; building from source")) {
      found = await locateIpa();
    }
  }

  if (found.ipaPath === null) {
    if (found.explicitMissing) {
      throw DeviceError.failure(
        "unsigned_ipa_missing",
        `Specified unsigned iOS device helper .ipa does not exist: ${found.explicitMissing}`,
      );
    }
    throw DeviceError.failure(
      "unsigned_ipa_missing",
      `Prebuilt unsigned arm64 helper .ipa (${UNSIGNED_IPA_FILENAME}) not found (searched: ${found.searched.join(", ")}). Pass ipaPath to runHelperSetup, set TEA_IOS_HELPER_IPA, or run from a TEA checkout with apps/ios-helper/scripts/build-device-unsigned.sh.`,
    );
  }
  log(`      IPA: ${found.ipaPath} (${found.source})`);

  log("[3/5] Resolving provisioning profile & resigning helper .app...");
  const resigned = await deps.resignRunner({
    udid: selected.udid,
    ipaPath: found.ipaPath,
    cacheRootDir: path.join(homeDir, ".TEA", "ios-helper", "device", "resigned"),
    explicitProfilePath: opts.profilePath?.trim() || env.TEA_IOS_PROVISIONING_PROFILE,
    force: Boolean(opts.force),
    homeDir,
    execFile: deps.execFile,
  });
  log(
    `      Profile: "${resigned.profile.name}" (uuid=${resigned.profile.uuid}, source=${resigned.discoverySource})`,
  );
  log(
    `      Signed: bundle_id=${resigned.runnerBundleId}, cert="${resigned.certName}", status=${resigned.reusedCache ? "cache_hit" : "freshly_resigned"}`,
  );

  log(`[4/5] Checking installation of ${resigned.runnerBundleId} on "${selected.name}"...`);
  const alreadyInstalled =
    resigned.reusedCache && !opts.force
      ? await deps.devicectl
          .hasInstalledApp(selected.identifier, resigned.runnerBundleId)
          .catch(() => false)
      : false;

  if (alreadyInstalled) {
    log(
      `[5/5] Helper ${resigned.runnerBundleId} is already installed and matches the cached resign. Pass --force to reinstall.`,
    );
  } else {
    log(
      `[5/5] Installing ${resigned.runnerBundleId} onto "${selected.name}" via xcrun devicectl...`,
    );
    await deps.devicectl.installApp(selected.identifier, resigned.signedAppPath);
    log(
      "      Installed! Note: if this is your first install with this signing identity, trust it under Settings -> General -> VPN & Device Management on the device.",
    );
  }

  log(
    `Done! iOS Device helper (${resigned.runnerBundleId}) is ready on "${selected.name}" (${selected.udid}). You can now run preflight.`,
  );
  return {
    platform: "ios-device",
    device: selected.udid,
    summary: `iOS Device helper ${resigned.runnerBundleId} ready on "${selected.name}" (${selected.udid}).`,
    steps,
  };
}

export async function runHelperSetup(
  opts: HelperSetupOptions,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  switch (opts.platform) {
    case "android":
      return setupAndroidHelper(opts, depOverrides);
    case "ios-simulator":
      return setupIosSimulatorHelper(opts, depOverrides);
    case "ios-device":
      return setupIosDeviceHelper(opts, depOverrides);
  }
}
