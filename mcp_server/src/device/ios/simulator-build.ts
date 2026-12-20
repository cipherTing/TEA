import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isTimeoutOrCancelled } from "../../errors.js";
import { type ExecFileFn, type FsOps, type FsStatLike, asTextOutput } from "../process.js";
import { DeviceError } from "../types.js";
import { isPlistDict, parsePlistXml } from "./plist.js";
import { getTeaPackageVersion } from "./release-assets.js";

export const SIMULATOR_RUNNER_BUNDLE_ID = "dev.tea.helper.uitests.xctrunner";

export interface SimulatorBuildDeps extends FsOps {
  execFile: ExecFileFn;
  homeDir?: () => string;
  cwd?: () => string;
  arch?: () => string;
  env?: () => NodeJS.ProcessEnv;
  helperRootDir?: () => string;
}

function parseXcodeVersionTag(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const line0 = lines[0]?.split(/\s+/) ?? [];
  const line1 = lines[1]?.split(/\s+/) ?? [];
  const ver = line0[1] ?? "";
  const bld = line1[line1.length - 1] ?? "";
  const raw = ver && bld ? `${ver}-${bld}` : ver || bld;
  return raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

export function parsePlistShortVersion(xml: string): string | null {
  try {
    const parsed = parsePlistXml(xml);
    if (isPlistDict(parsed) && typeof parsed.CFBundleShortVersionString === "string") {
      const trimmed = parsed.CFBundleShortVersionString.trim();
      if (trimmed) return trimmed;
    }
  } catch {
    // Ignore invalid plist XML
  }
  return null;
}

function getArch(deps: SimulatorBuildDeps): string {
  const raw = deps.arch?.() ?? process.arch;
  return raw === "x64" ? "x86_64" : raw;
}

export async function resolveHelperRootDir(
  deps: Pick<SimulatorBuildDeps, "stat" | "cwd" | "env" | "helperRootDir">,
): Promise<string> {
  if (deps.helperRootDir) return deps.helperRootDir();
  const envDir = (deps.env?.() ?? process.env).TEA_IOS_HELPER_DIR?.trim();
  if (envDir) return path.resolve(envDir);

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(deps.cwd?.() ?? process.cwd(), "apps", "ios-helper"),
    path.resolve(here, "..", "..", "..", "..", "apps", "ios-helper"),
  ];
  for (const candidate of candidates) {
    try {
      const st = await deps.stat(path.join(candidate, "scripts", "build-simulator.sh"));
      if (st.isFile()) return candidate;
    } catch {
      // Continue searching
    }
  }
  throw DeviceError.command("Could not locate apps/ios-helper/scripts/build-simulator.sh.");
}

async function collectTrackedHelperSourceFiles(deps: FsOps, helperRoot: string): Promise<string[]> {
  const trackedExts = [".swift", ".h", ".m", ".plist", ".pbxproj", ".strings", ".png", ".json"];
  const relSet = new Set<string>();

  const walkDir = async (dirPath: string): Promise<void> => {
    let entries: string[];
    try {
      entries = await deps.readDir(dirPath);
    } catch {
      return;
    }
    for (const name of [...entries].sort()) {
      const full = path.join(dirPath, name);
      let st: FsStatLike;
      try {
        st = await deps.stat(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        await walkDir(full);
      } else if (st.isFile() && trackedExts.some((ext) => name.endsWith(ext))) {
        relSet.add(path.relative(helperRoot, full).split(path.sep).join("/"));
      }
    }
  };

  await walkDir(path.join(helperRoot, "Runner"));
  await walkDir(path.join(helperRoot, "Packages", "TeaIosCore", "Sources"));

  const fixedFiles = [
    path.join(helperRoot, "Packages", "TeaIosCore", "Package.swift"),
    path.join(helperRoot, "TeaHelper.xcodeproj", "project.pbxproj"),
    path.join(
      helperRoot,
      "TeaHelper.xcodeproj",
      "xcshareddata",
      "xcschemes",
      "TeaHelperUITests.xcscheme",
    ),
    path.join(helperRoot, "scripts", "ensure-wda.sh"),
    path.join(helperRoot, "scripts", "localize-runner.sh"),
  ];
  for (const full of fixedFiles) {
    try {
      if ((await deps.stat(full)).isFile()) {
        relSet.add(path.relative(helperRoot, full).split(path.sep).join("/"));
      }
    } catch {
      // File optional in mock harnesses
    }
  }

  return [...relSet].sort();
}

async function computeHelperSourceHash(deps: FsOps, helperRoot: string): Promise<string> {
  const relFiles = await collectTrackedHelperSourceFiles(deps, helperRoot);
  const hash = createHash("sha256");
  for (const rel of relFiles) {
    hash.update(rel, "utf8");
    hash.update("\0");
    try {
      const content = await deps.readFile(path.join(helperRoot, rel));
      hash.update(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
    } catch {
      // Ignore transient unreadable file in mock harnesses
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

export async function resolveSimulatorCacheDir(
  deps: SimulatorBuildDeps,
  helperRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  const env = deps.env?.() ?? process.env;
  const explicit = env.TEA_IOS_HELPER_CACHE_DIR?.trim();
  if (explicit) return explicit;

  const defaultVersion = getTeaPackageVersion();
  let version = defaultVersion;
  try {
    const plistRaw = asTextOutput(
      await deps.readFile(path.join(helperRoot, "Runner", "Info.plist"), "utf8"),
    );
    version = parsePlistShortVersion(plistRaw) ?? defaultVersion;
  } catch {
    // Fall back to package version
  }

  let xcodeTag = "unknown";
  try {
    const verOut = await deps.execFile("xcodebuild", ["-version"], {
      timeout: 10_000,
      signal,
    });
    if (verOut.success) xcodeTag = parseXcodeVersionTag(asTextOutput(verOut.stdout));
  } catch (err) {
    if (isTimeoutOrCancelled(err)) throw err;
  }

  const sourceHash = await computeHelperSourceHash(deps, helperRoot);
  return path.join(
    deps.homeDir?.() ?? os.homedir(),
    ".TEA",
    "ios-helper",
    `${version}-${getArch(deps)}-${xcodeTag}-${sourceHash}`,
  );
}
