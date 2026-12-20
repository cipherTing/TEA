// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const GITHUB_REPO = "cipherTing/TEA";
const ZIP_TIMEOUT_MS = 60_000;

/**
 * Deterministically maps a stable semver string (MAJOR.MINOR.PATCH) to an Android versionCode:
 *   versionCode = MAJOR * 10000 + MINOR * 100 + PATCH
 * Rejects prereleases, build metadata, 0.0.0, or MINOR/PATCH >= 100 to guarantee monotonicity.
 * @param {string} semver
 * @returns {number}
 */
export function computeAndroidVersionCode(semver) {
  if (typeof semver !== "string") {
    throw new Error(`Invalid semver: expected string, got ${typeof semver}`);
  }
  const trimmed = semver.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid semver "${semver}": expected strict MAJOR.MINOR.PATCH without prerelease or v-prefix.`,
    );
  }
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (minor > 99 || patch > 99) {
    throw new Error(
      `Semver "${trimmed}" out of range for Android versionCode mapping (minor/patch must be 0..99).`,
    );
  }
  const code = major * 10_000 + minor * 100 + patch;
  if (code <= 0 || code > 2_100_000_000) {
    throw new Error(
      `Computed Android versionCode ${code} for "${trimmed}" must be a positive 32-bit int.`,
    );
  }
  return code;
}

/**
 * Asserts that a Git release tag exactly equals `v${pkgVersion}` and returns `pkgVersion`.
 * @param {string} tag
 * @param {string} pkgVersion
 * @returns {string}
 */
export function assertTagMatchesPackageVersion(tag, pkgVersion) {
  const expected = `v${pkgVersion}`;
  if (tag !== expected) {
    throw new Error(
      `Release tag mismatch: expected "${expected}" to match package.json version "${pkgVersion}", got "${tag}".`,
    );
  }
  computeAndroidVersionCode(pkgVersion);
  return pkgVersion;
}

/**
 * Stream-hashes a file with SHA-256 without buffering the entire artifact in memory.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * @param {string} target
 * @returns {boolean}
 */
function isRelativeTarget(target) {
  return !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target);
}

/**
 * @param {string} line
 * @returns {{ char: string; count: number } | null}
 */
function matchFenceOpen(line) {
  const trimmed = line.replace(/^[ \t]+/, "");
  const first = trimmed[0];
  if (first !== "`" && first !== "~") return null;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === first) count += 1;
  if (count < 3) return null;
  const rest = trimmed.slice(count);
  if (first === "`" && rest.includes("`")) return null;
  return { char: first, count };
}

/**
 * @param {string} line
 * @param {string} fenceChar
 * @param {number} fenceLen
 * @returns {boolean}
 */
function isFenceClose(line, fenceChar, fenceLen) {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

/**
 * @param {string} value
 * @param {string} rawBase
 * @returns {string}
 */
function rewriteSrcset(value, rawBase) {
  return value
    .split(",")
    .map((candidate) => {
      const m = /^(\s*)(\S+)([\s\S]*)$/.exec(candidate);
      if (!m) return candidate;
      const lead = m[1] ?? "";
      const url = m[2] ?? "";
      const descriptor = m[3] ?? "";
      if (!isRelativeTarget(url)) return candidate;
      return `${lead}${rawBase}/${url.replace(/^\.\//, "")}${descriptor}`;
    })
    .join(",");
}

/**
 * Rewrites repository-relative HTML/Markdown links and multi-descriptor `srcset` URLs
 * to GitHub raw/blob URLs for npm README rendering, skipping fenced code blocks.
 * @param {string} readmeText
 * @param {string} ref
 * @returns {string}
 */
export function rewriteReadmeForNpm(readmeText, ref) {
  const rawBase = `https://raw.githubusercontent.com/${GITHUB_REPO}/${ref}`;
  const blobBase = `https://github.com/${GITHUB_REPO}/blob/${ref}`;

  /** @param {string} segment */
  const rewriteSegment = (segment) => {
    let out = segment.replace(/\b(srcset|src|href)="([^"]+)"/gi, (full, attr, target) => {
      const lowerAttr = String(attr).toLowerCase();
      if (lowerAttr === "srcset") {
        return `${attr}="${rewriteSrcset(String(target), rawBase)}"`;
      }
      const trimmed = String(target).trim();
      if (!isRelativeTarget(trimmed)) return full;
      const clean = trimmed.replace(/^\.\//, "");
      const base = lowerAttr === "href" ? blobBase : rawBase;
      return `${attr}="${base}/${clean}"`;
    });

    out = out.replace(/(!?\[[^\]]*\])\(([^)]+)\)/g, (full, label, target) => {
      const trimmed = String(target).trim();
      if (!isRelativeTarget(trimmed)) return full;
      const clean = trimmed.replace(/^\.\//, "");
      const base = String(label).startsWith("!") ? rawBase : blobBase;
      return `${label}(${base}/${clean})`;
    });

    return out;
  };

  // Preserve original LF/CRLF line endings while skipping fenced code blocks.
  const parts = readmeText.split(/(\r?\n)/);
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] ?? "";
    if (!fenceChar) {
      const open = matchFenceOpen(line);
      if (open) {
        fenceChar = open.char;
        fenceLen = open.count;
        continue;
      }
      parts[i] = rewriteSegment(line);
    } else if (isFenceClose(line, fenceChar, fenceLen)) {
      fenceChar = "";
      fenceLen = 0;
    }
  }

  return parts.join("");
}

/**
 * Validates optional iOS Simulator Helper zip path before mutating any output directories.
 * @param {string | null | undefined} iosSimulatorZipPath
 * @returns {string | undefined}
 */
function validateOptionalIosSimulatorZip(iosSimulatorZipPath) {
  if (iosSimulatorZipPath === undefined || iosSimulatorZipPath === null) {
    return undefined;
  }
  if (
    typeof iosSimulatorZipPath !== "string" ||
    !iosSimulatorZipPath.trim() ||
    !existsSync(iosSimulatorZipPath)
  ) {
    throw new Error(`iOS Simulator Helper zip not found: ${iosSimulatorZipPath}`);
  }
  return iosSimulatorZipPath;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function formatExecError(err) {
  if (!(err instanceof Error)) return String(err);
  const rec =
    /** @type {{ stderr?: Buffer | string; stdout?: Buffer | string; code?: string | number; signal?: string }} */ (
      err
    );
  const stderr = rec.stderr ? String(rec.stderr).trim() : "";
  const stdout = rec.stdout ? String(rec.stdout).trim() : "";
  const detail = stderr || stdout || err.message;
  if (rec.code === "ETIMEDOUT" || rec.signal === "SIGTERM") {
    return `python3 zip builder timed out after ${ZIP_TIMEOUT_MS}ms: ${detail}`;
  }
  return `python3 zip builder failed: ${detail}`;
}

/**
 * Stages the built Android Helper APK, its output-metadata.json, optional prebuilt
 * iOS Simulator Helper zip, rewritten README.md, and LICENSE into `mcp_server/` for
 * `npm pack` / `npm publish`.
 * All input paths and metadata are validated before any destination directory is cleared.
 * @param {{
 *   repoRoot: string;
 *   apkPath: string;
 *   metadataPath: string;
 *   iosSimulatorZipPath?: string | null | undefined;
 *   expectedVersion?: string | undefined;
 *   expectedVersionCode?: number | undefined;
 * }} opts
 * @returns {{
 *   stagedApk: string;
 *   stagedMetadata: string;
 *   stagedIosSimulatorZip?: string;
 * }}
 */
export function stageNpmPackageAssets({
  repoRoot,
  apkPath,
  metadataPath,
  iosSimulatorZipPath,
  expectedVersion,
  expectedVersionCode,
}) {
  if (!existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  if (!existsSync(metadataPath)) {
    throw new Error(`APK output-metadata.json not found: ${metadataPath}`);
  }
  let parsedMeta;
  try {
    parsedMeta = JSON.parse(readFileSync(metadataPath, "utf8"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid output-metadata.json at ${metadataPath}: ${message}`);
  }
  const elem = parsedMeta?.elements?.[0];
  if (
    typeof elem?.versionCode !== "number" ||
    !Number.isInteger(elem.versionCode) ||
    elem.versionCode <= 0
  ) {
    throw new Error(
      `output-metadata.json missing valid positive integer versionCode: ${metadataPath}`,
    );
  }
  if (typeof elem?.versionName !== "string" || !elem.versionName.trim()) {
    throw new Error(`output-metadata.json missing valid non-empty versionName: ${metadataPath}`);
  }
  if (expectedVersionCode !== undefined && elem.versionCode !== expectedVersionCode) {
    throw new Error(
      `APK output-metadata.json versionCode mismatch: expected ${expectedVersionCode}, got ${elem.versionCode}. Rebuild Android Helper with -PteaVersionCode=${expectedVersionCode}.`,
    );
  }
  if (expectedVersion !== undefined && elem.versionName.trim() !== expectedVersion) {
    throw new Error(
      `APK output-metadata.json versionName mismatch: expected "${expectedVersion}", got "${elem.versionName.trim()}". Rebuild Android Helper with -PteaVersionName=${expectedVersion}.`,
    );
  }

  const validIosZip = validateOptionalIosSimulatorZip(iosSimulatorZipPath);

  const readmeSrc = path.join(repoRoot, "README.md");
  const licenseSrc = path.join(repoRoot, "LICENSE");
  if (!existsSync(readmeSrc)) throw new Error(`Missing root README.md at ${readmeSrc}`);
  if (!existsSync(licenseSrc)) throw new Error(`Missing root LICENSE at ${licenseSrc}`);

  const ref = expectedVersion ? `v${expectedVersion}` : "main";
  const rewrittenReadme = rewriteReadmeForNpm(readFileSync(readmeSrc, "utf8"), ref);

  // Only mutate mcp_server/ output directories after every input is validated and read.
  const mcpDir = path.join(repoRoot, "mcp_server");
  const apksDir = path.join(mcpDir, "apks");
  const iosHelperDir = path.join(mcpDir, "ios-helper");
  rmSync(apksDir, { recursive: true, force: true });
  mkdirSync(apksDir, { recursive: true });
  rmSync(iosHelperDir, { recursive: true, force: true });

  /** @type {string | undefined} */
  let stagedIosSimulatorZip;
  if (validIosZip) {
    mkdirSync(iosHelperDir, { recursive: true });
    stagedIosSimulatorZip = path.join(iosHelperDir, "tea-ios-helper-simulator.zip");
    copyFileSync(validIosZip, stagedIosSimulatorZip);
  }

  const stagedApk = path.join(apksDir, "app-release.apk");
  const stagedMetadata = path.join(apksDir, "output-metadata.json");
  copyFileSync(apkPath, stagedApk);
  copyFileSync(metadataPath, stagedMetadata);
  writeFileSync(path.join(mcpDir, "README.md"), rewrittenReadme, "utf8");
  copyFileSync(licenseSrc, path.join(mcpDir, "LICENSE"));

  return {
    stagedApk,
    stagedMetadata,
    ...(stagedIosSimulatorZip ? { stagedIosSimulatorZip } : {}),
  };
}

/**
 * Builds GitHub Release assets in `outDir`:
 *   - tea-android-helper-v<version>.apk
 *   - tea-ios-helper-simulator-v<version>.zip (when `iosSimulatorZipPath` is provided)
 *   - tea-skills-v<version>.zip (deterministic mtime, cleanly containing tea/ and tea-archive/)
 *   - SHA256SUMS.txt (computed via streaming SHA-256)
 * @param {{
 *   repoRoot: string;
 *   version: string;
 *   apkPath: string;
 *   iosSimulatorZipPath?: string | null | undefined;
 *   outDir: string;
 * }} opts
 * @returns {Promise<{
 *   apkOut: string;
 *   iosSimulatorZipOut?: string;
 *   skillsZipOut: string;
 *   checksumsOut: string;
 * }>}
 */
export async function buildReleaseBundle({
  repoRoot,
  version,
  apkPath,
  iosSimulatorZipPath,
  outDir,
}) {
  computeAndroidVersionCode(version);
  if (!existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  const validIosZip = validateOptionalIosSimulatorZip(iosSimulatorZipPath);
  const skillsDir = path.join(repoRoot, "skills");
  for (const name of ["tea", "tea-archive"]) {
    if (!existsSync(path.join(skillsDir, name, "SKILL.md"))) {
      throw new Error(`Missing required skill directory: ${path.join(skillsDir, name)}`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const apkName = `tea-android-helper-v${version}.apk`;
  const iosSimulatorZipName = `tea-ios-helper-simulator-v${version}.zip`;
  const skillsZipName = `tea-skills-v${version}.zip`;
  const apkOut = path.join(outDir, apkName);
  const iosSimulatorZipOut = validIosZip ? path.join(outDir, iosSimulatorZipName) : undefined;
  const skillsZipOut = path.join(outDir, skillsZipName);
  const checksumsOut = path.join(outDir, "SHA256SUMS.txt");

  if (path.resolve(apkPath) !== path.resolve(apkOut)) {
    copyFileSync(apkPath, apkOut);
  }
  if (
    validIosZip &&
    iosSimulatorZipOut &&
    path.resolve(validIosZip) !== path.resolve(iosSimulatorZipOut)
  ) {
    copyFileSync(validIosZip, iosSimulatorZipOut);
  }

  const pyScript = `
import os, pathlib, stat, sys, zipfile
skills_root = pathlib.Path(sys.argv[1])
out_zip = pathlib.Path(sys.argv[2])
skip_dirs = {"__pycache__", ".git", ".DS_Store"}
skip_exts = {".pyc", ".pyo"}
fixed_time = (1980, 1, 1, 0, 0, 0)
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for skill in ("tea", "tea-archive"):
        base = skills_root / skill
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs)
            for fname in sorted(filenames):
                if fname == ".DS_Store" or pathlib.Path(fname).suffix in skip_exts:
                    continue
                full = pathlib.Path(dirpath) / fname
                arcname = full.relative_to(skills_root).as_posix()
                mode = stat.S_IMODE(full.stat().st_mode)
                info = zipfile.ZipInfo(arcname, date_time=fixed_time)
                info.create_system = 3
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (stat.S_IFREG | (mode if mode else 0o644)) << 16
                zf.writestr(info, full.read_bytes())
`;
  try {
    execFileSync("python3", ["-B", "-c", pyScript, skillsDir, skillsZipOut], {
      stdio: "pipe",
      timeout: ZIP_TIMEOUT_MS,
    });
  } catch (err) {
    throw new Error(formatExecError(err));
  }

  const lines = [`${await sha256File(apkOut)}  ${apkName}`];
  if (iosSimulatorZipOut) {
    lines.push(`${await sha256File(iosSimulatorZipOut)}  ${iosSimulatorZipName}`);
  }
  lines.push(`${await sha256File(skillsZipOut)}  ${skillsZipName}`);
  writeFileSync(checksumsOut, `${lines.join("\n")}\n`, "utf8");

  return {
    apkOut,
    ...(iosSimulatorZipOut ? { iosSimulatorZipOut } : {}),
    skillsZipOut,
    checksumsOut,
  };
}
