import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createScopedTimeout } from "../../abort.js";
import { TeaError } from "../../errors.js";
import { formatFetchErrorDetail } from "../helper-http.js";
import { type ExecFileFn, asRecord, defaultExecFile, execFailureDetail } from "../process.js";
import { DeviceError, redactHomePath } from "../types.js";

export const DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX =
  "https://github.com/cipherTing/TEA/releases/download";
export const SHA256SUMS_FILENAME = "SHA256SUMS.txt";
const BUNDLED_SIMULATOR_ZIP_FILENAME = "tea-ios-helper-simulator.zip";

function mcpPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

/**
 * Locates the prebuilt iOS Simulator helper archive bundled inside the `tea-mcp`
 * npm package (`mcp_server/ios-helper/tea-ios-helper-simulator.zip`), or returns
 * `null` when running from an unstaged source checkout.
 */
export function resolveBundledSimulatorZip(opts?: {
  packageDir?: string;
  exists?: (filePath: string) => boolean;
}): string | null {
  const candidate = path.join(
    opts?.packageDir ?? mcpPackageRoot(),
    "ios-helper",
    BUNDLED_SIMULATOR_ZIP_FILENAME,
  );
  const check = opts?.exists ?? existsSync;
  return check(candidate) ? candidate : null;
}

const DEFAULT_CHECKSUM_TIMEOUT_MS = 30_000;
const DEFAULT_ARCHIVE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 120_000;

let cachedPackageVersion: string | null = null;

/**
 * Reads the package version dynamically from `mcp_server/package.json`
 * (single source of truth; zero hardcoded release versions).
 */
export function getTeaPackageVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw DeviceError.command(
      `Could not parse mcp_server/package.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const rec = asRecord(parsed);
  const version = typeof rec?.version === "string" ? rec.version.trim() : "";
  if (!version) {
    throw DeviceError.command("Could not read package version from mcp_server/package.json.");
  }
  cachedPackageVersion = version;
  return version;
}

function normalizeReleaseVersion(version?: string): string {
  const raw = (version ?? getTeaPackageVersion()).trim().replace(/^v/i, "");
  if (!raw || /[/\\]/.test(raw) || raw === "." || raw === ".." || /\s/.test(raw)) {
    throw DeviceError.failure(
      "invalid_argument",
      `Invalid TEA release version: ${JSON.stringify(version ?? "")}`,
    );
  }
  return raw;
}

export function simulatorReleaseAssetName(version?: string): string {
  return `tea-ios-helper-simulator-v${normalizeReleaseVersion(version)}.zip`;
}

export function resolveReleaseBaseUrl(opts?: {
  version?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const override = (opts?.env ?? process.env).TEA_RELEASE_BASE_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  return `${DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX}/v${normalizeReleaseVersion(opts?.version)}`;
}

export function resolvePrebuiltSimulatorReleaseDir(homeDir: string, version?: string): string {
  return path.join(
    homeDir,
    ".TEA",
    "ios-helper",
    "releases",
    `v${normalizeReleaseVersion(version)}`,
    "simulator",
  );
}

/**
 * Parses a standard `sha256sum` / `shasum -a 256` manifest (`<64-hex>  <filename>`)
 * and returns the lowercase hex SHA-256 for `filename`, or `null` when missing,
 * malformed, or conflicting.
 */
export function parseSha256Sums(content: string, filename: string): string | null {
  let matched: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const hash = match[1].toLowerCase();
    const entryName = match[2].trim().replace(/^\.\//, "");
    if (entryName !== filename) continue;
    if (matched !== null && matched !== hash) return null;
    matched = hash;
  }
  return matched;
}

function redactInText(text: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/\/+$/, "");
  return trimmedHome ? text.split(trimmedHome).join("~") : text;
}

function classifyDownloadError(
  err: unknown,
  action: string,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  timedOut = false,
): TeaError {
  if (err instanceof TeaError) return err;
  if (signal?.aborted) {
    return TeaError.cancelled(`Cancelled while ${action} ${url}.`, { cause: err });
  }
  if (timedOut || (err instanceof Error && err.name === "TimeoutError")) {
    return TeaError.timeout(`Timed out after ${timeoutMs}ms while ${action} ${url}.`, {
      cause: err,
    });
  }
  return TeaError.unreachable(`Failed while ${action} ${url}: ${formatFetchErrorDetail(err)}`, {
    cause: err,
  });
}

async function fetchWithTimeout(
  fetchFn: typeof globalThis.fetch,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ response: Response; scoped: ReturnType<typeof createScopedTimeout> }> {
  if (signal?.aborted) {
    throw TeaError.cancelled(`Cancelled while downloading ${url}.`);
  }
  const scoped = createScopedTimeout(timeoutMs, signal);
  let res: Response;
  try {
    res = await fetchFn(url, {
      redirect: "follow",
      signal: scoped.signal,
    });
  } catch (err) {
    const didTimeout = scoped.timedOut();
    scoped.dispose();
    throw classifyDownloadError(err, "downloading", url, timeoutMs, signal, didTimeout);
  }

  if (!res.ok) {
    scoped.dispose();
    const statusSuffix = res.statusText ? ` ${res.statusText}` : "";
    await res.body?.cancel().catch((err: unknown) => {
      void err;
    });
    throw TeaError.unreachable(`Failed to download ${url}: HTTP ${res.status}${statusSuffix}.`);
  }
  return { response: res, scoped };
}

async function writeAllBytes(fh: fsp.FileHandle, buf: Buffer): Promise<number> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write returned 0 bytes.");
    }
    offset += bytesWritten;
  }
  return offset;
}

async function streamResponseToFileAndHash(
  res: Response,
  destPath: string,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  scoped?: ReturnType<typeof createScopedTimeout>,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const fh = await fsp.open(destPath, "w");
  try {
    if (res.body) {
      for await (const chunk of res.body) {
        if (signal?.aborted) {
          throw TeaError.cancelled(`Cancelled while downloading ${url}.`);
        }
        if (scoped?.timedOut()) {
          throw TeaError.timeout(`Timed out after ${timeoutMs}ms while reading ${url}.`);
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) continue;
        hash.update(buf);
        bytes += await writeAllBytes(fh, buf);
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      hash.update(buf);
      bytes = await writeAllBytes(fh, buf);
    }
  } catch (err) {
    await res.body?.cancel().catch((cancelErr: unknown) => {
      void cancelErr;
    });
    throw classifyDownloadError(
      err,
      "reading",
      url,
      timeoutMs,
      signal,
      scoped?.timedOut() ?? false,
    );
  } finally {
    await fh.close().catch((err: unknown) => {
      void err;
    });
  }
  return { sha256: hash.digest("hex").toLowerCase(), bytes };
}

function isEnoentError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (err as NodeJS.ErrnoException).code === "ENOENT" || /\bENOENT\b/.test(err.message);
}

function isSafeZipEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes("\0") || entryName.includes("\\")) return false;
  if (entryName.startsWith("/") || /^[A-Za-z]:/.test(entryName)) return false;
  return !entryName.split("/").some((seg) => seg === "..");
}

interface ZipCentralDirectoryEntry {
  name: string;
  isSymlink: boolean;
}

function listZipCentralDirectoryEntries(zipBytes: Buffer): ZipCentralDirectoryEntry[] | null {
  const MIN_EOCD_LEN = 22;
  const MAX_COMMENT_LEN = 0xffff;
  if (zipBytes.length < MIN_EOCD_LEN) return null;

  const searchStart = Math.max(0, zipBytes.length - MIN_EOCD_LEN - MAX_COMMENT_LEN);
  let eocdOffset = -1;
  for (let i = zipBytes.length - MIN_EOCD_LEN; i >= searchStart; i -= 1) {
    if (
      zipBytes.readUInt32LE(i) === 0x06054b50 &&
      i + MIN_EOCD_LEN + zipBytes.readUInt16LE(i + 20) === zipBytes.length
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const entryCount = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOffset
  ) {
    return null;
  }

  const entries: ZipCentralDirectoryEntry[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (pos + 46 > cdEnd || zipBytes.readUInt32LE(pos) !== 0x02014b50) return null;
    const versionMadeBy = zipBytes.readUInt16LE(pos + 4);
    const nameLen = zipBytes.readUInt16LE(pos + 28);
    const extraLen = zipBytes.readUInt16LE(pos + 30);
    const commentLen = zipBytes.readUInt16LE(pos + 32);
    const externalAttr = zipBytes.readUInt32LE(pos + 38);
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) return null;
    const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const creatorOs = versionMadeBy >>> 8;
    // Check both UNIX (3) and macOS/Darwin (19) creator OS bytes for symlinks
    const madeByPosix = creatorOs === 3 || creatorOs === 19;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    const isSymlink = madeByPosix && unixMode === 0o120000;
    entries.push({ name, isSymlink });
    pos = headerEnd;
  }
  if (pos !== cdEnd) return null;
  return entries;
}

async function validateZipEntriesBeforeExtract(zipPath: string, homeDir: string): Promise<void> {
  const redactedZip = redactHomePath(zipPath, homeDir);
  const entries = listZipCentralDirectoryEntries(await fsp.readFile(zipPath));
  if (!entries) {
    throw DeviceError.command(`Downloaded archive ${redactedZip} is not a valid ZIP archive.`);
  }
  for (const entry of entries) {
    if (!isSafeZipEntryPath(entry.name)) {
      throw DeviceError.command(
        `Refusing to extract unsafe ZIP entry ${JSON.stringify(entry.name)} from ${redactedZip}.`,
      );
    }
    if (entry.isSymlink) {
      throw DeviceError.command(
        `Refusing to extract unsafe ZIP symlink entry ${JSON.stringify(entry.name)} from ${redactedZip}.`,
      );
    }
  }
}

function isPathContainedIn(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function assertExtractedTreeContained(rootDir: string, homeDir: string): Promise<void> {
  const realRoot = await fsp.realpath(rootDir);
  const redactedRoot = redactHomePath(rootDir, homeDir);
  const queue: string[] = [realRoot];

  while (queue.length > 0) {
    const dir = queue.pop();
    if (!dir) continue;
    for (const name of await fsp.readdir(dir)) {
      const full = path.join(dir, name);
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink()) {
        const directResolved = path.resolve(dir, await fsp.readlink(full));
        if (!isPathContainedIn(realRoot, directResolved)) {
          throw DeviceError.command(
            `Refusing extracted archive in ${redactedRoot}: symlink escapes archive root (${name}).`,
          );
        }
        const finalReal = await fsp.realpath(full).catch(() => null);
        if (finalReal !== null && !isPathContainedIn(realRoot, finalReal)) {
          throw DeviceError.command(
            `Refusing extracted archive in ${redactedRoot}: symlink chain escapes archive root (${name}).`,
          );
        }
      } else if (st.isDirectory()) {
        queue.push(full);
      }
    }
  }
}

export async function extractZipSafely(
  zipPath: string,
  destDir: string,
  homeDir: string,
  opts: {
    execFile: ExecFileFn;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<void> {
  await validateZipEntriesBeforeExtract(zipPath, homeDir);

  const timeout = opts.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
  const redactedZip = redactHomePath(zipPath, homeDir);
  const redactedDest = redactHomePath(destDir, homeDir);
  const commands: Array<[string, string[]]> =
    (opts.platform ?? process.platform) === "darwin"
      ? [
          ["ditto", ["-x", "-k", zipPath, destDir]],
          ["unzip", ["-q", "-o", zipPath, "-d", destDir]],
        ]
      : [["unzip", ["-q", "-o", zipPath, "-d", destDir]]];

  for (let i = 0; i < commands.length; i += 1) {
    const cmd = commands[i];
    if (!cmd) continue;
    const [tool, args] = cmd;
    try {
      const res = await opts.execFile(tool, args, { timeout, signal: opts.signal });
      if (!res.success) {
        throw DeviceError.command(
          `Failed to extract ${redactedZip} into ${redactedDest} via ${tool}: ${redactInText(execFailureDetail(res, `${tool} exited non-zero`), homeDir)}`,
        );
      }
      break;
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      if (i + 1 < commands.length && isEnoentError(err)) continue;
      throw DeviceError.command(
        `Failed to extract ${redactedZip} via ${tool}: ${redactInText(err instanceof Error ? err.message : String(err), homeDir)}`,
      );
    }
  }

  await assertExtractedTreeContained(destDir, homeDir);
}

async function hasSimulatorRunnerApp(rootDir: string): Promise<boolean> {
  const productsDir = path.join(rootDir, "Build", "Products");
  const entries = await fsp.readdir(productsDir).catch(() => [] as string[]);
  const subdirs = Array.from(
    new Set([
      "Release-iphonesimulator",
      "Debug-iphonesimulator",
      ...entries.filter((name) => name.endsWith("-iphonesimulator")),
    ]),
  );
  for (const sub of subdirs) {
    const runnerDir = path.join(productsDir, sub, "TeaHelperUITests-Runner.app");
    const isDir = await fsp
      .stat(runnerDir)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (isDir) return true;
  }
  return false;
}

async function findExtractedXctestrun(rootDir: string): Promise<string | null> {
  const productsDir = path.join(rootDir, "Build", "Products");
  const entries = await fsp.readdir(productsDir).catch(() => [] as string[]);
  for (const name of [...entries].sort()) {
    if (!name.endsWith(".xctestrun")) continue;
    const st = await fsp.lstat(path.join(productsDir, name)).catch(() => null);
    if (st?.isFile()) return name;
  }
  return null;
}

export interface ExtractBundledSimulatorZipOptions {
  zipPath: string;
  homeDir?: string;
  version?: string;
  targetDir?: string;
  execFile?: ExecFileFn;
  platform?: NodeJS.Platform;
  extractTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface ExtractedSimulatorArchive {
  xctestrunPath: string;
  cacheDir: string;
  productsDir: string;
  version: string;
}

/**
 * Safely extracts a local bundled `tea-ios-helper-simulator.zip` into the target
 * simulator cache directory with zero network access, enforcing ZIP path/symlink checks.
 */
export async function extractBundledSimulatorZip(
  opts: ExtractBundledSimulatorZipOptions,
): Promise<ExtractedSimulatorArchive> {
  const homeDir = opts.homeDir ?? os.homedir();
  const version = normalizeReleaseVersion(opts.version);
  const execFileFn = opts.execFile ?? defaultExecFile;
  const log =
    opts.log ??
    ((line: string) => {
      void line;
    });
  const targetDir = opts.targetDir ?? resolvePrebuiltSimulatorReleaseDir(homeDir, version);
  const parentDir = path.dirname(targetDir);
  const redactedTarget = redactHomePath(targetDir, homeDir);
  const redactedZip = redactHomePath(opts.zipPath, homeDir);

  await fsp.mkdir(parentDir, { recursive: true });
  const tmpExtractDir = path.join(parentDir, `.simulator.bundled-${randomUUID()}`);
  let extractMovedToTarget = false;

  try {
    log(`Extracting bundled ${redactedZip} to ${redactedTarget}...`);
    await fsp.mkdir(tmpExtractDir, { recursive: true });
    await extractZipSafely(opts.zipPath, tmpExtractDir, homeDir, {
      execFile: execFileFn,
      platform: opts.platform,
      signal: opts.signal,
      timeoutMs: opts.extractTimeoutMs,
    });

    const xctestrunFileName = await findExtractedXctestrun(tmpExtractDir);
    if (!(await hasSimulatorRunnerApp(tmpExtractDir))) {
      throw DeviceError.command(
        `Bundled archive ${redactedZip} is missing TeaHelperUITests-Runner.app after extraction.`,
      );
    }

    try {
      await fsp.rm(targetDir, { recursive: true, force: true });
      await fsp.rename(tmpExtractDir, targetDir);
      extractMovedToTarget = true;
    } catch (err) {
      throw DeviceError.command(
        `Failed to install extracted simulator helper into ${redactedTarget}: ${redactInText(err instanceof Error ? err.message : String(err), homeDir)}`,
      );
    }

    const productsDir = path.join(targetDir, "Build", "Products");
    return {
      xctestrunPath: xctestrunFileName ? path.join(productsDir, xctestrunFileName) : "",
      cacheDir: targetDir,
      productsDir,
      version,
    };
  } finally {
    if (!extractMovedToTarget) {
      await fsp.rm(tmpExtractDir, { recursive: true, force: true }).catch((err: unknown) => {
        void err;
      });
    }
  }
}

export interface DownloadSimulatorReleaseOptions {
  homeDir?: string;
  version?: string;
  targetDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  execFile?: ExecFileFn;
  platform?: NodeJS.Platform;
  checksumTimeoutMs?: number;
  archiveTimeoutMs?: number;
  extractTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface DownloadedSimulatorRelease {
  xctestrunPath: string;
  cacheDir: string;
  productsDir: string;
  version: string;
  sha256: string;
  assetUrl: string;
}

/**
 * Downloads the prebuilt iOS Simulator helper archive from GitHub Releases
 * (or `TEA_RELEASE_BASE_URL`), enforces mandatory `SHA256SUMS.txt` verification,
 * extracts into a sibling temp directory, verifies `Build/Products/*.xctestrun`,
 * and swaps into the target cache directory.
 */
export async function downloadAndExtractSimulatorRelease(
  opts: DownloadSimulatorReleaseOptions = {},
): Promise<DownloadedSimulatorRelease> {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const version = normalizeReleaseVersion(opts.version);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const execFileFn = opts.execFile ?? defaultExecFile;
  const log =
    opts.log ??
    ((line: string) => {
      void line;
    });

  const baseUrl = resolveReleaseBaseUrl({ version, env });
  const assetName = simulatorReleaseAssetName(version);
  const checksumsUrl = `${baseUrl}/${SHA256SUMS_FILENAME}`;
  const assetUrl = `${baseUrl}/${assetName}`;
  const targetDir = opts.targetDir ?? resolvePrebuiltSimulatorReleaseDir(homeDir, version);
  const parentDir = path.dirname(targetDir);
  const redactedTarget = redactHomePath(targetDir, homeDir);

  const checksumTimeoutMs = opts.checksumTimeoutMs ?? DEFAULT_CHECKSUM_TIMEOUT_MS;
  log(`Downloading ${SHA256SUMS_FILENAME} from ${checksumsUrl}...`);
  const { response: checksumsRes, scoped: checksumsScoped } = await fetchWithTimeout(
    fetchFn,
    checksumsUrl,
    checksumTimeoutMs,
    opts.signal,
  );
  let checksumsText: string;
  try {
    checksumsText = await checksumsRes.text();
  } catch (err) {
    throw classifyDownloadError(
      err,
      "reading",
      checksumsUrl,
      checksumTimeoutMs,
      opts.signal,
      checksumsScoped.timedOut(),
    );
  } finally {
    checksumsScoped.dispose();
  }

  const expectedSha256 = parseSha256Sums(checksumsText, assetName);
  if (!expectedSha256) {
    throw DeviceError.command(
      `${SHA256SUMS_FILENAME} (${checksumsUrl}) does not contain a valid SHA-256 entry for ${assetName}.`,
    );
  }

  await fsp.mkdir(parentDir, { recursive: true });
  const tmpZipPath = path.join(parentDir, `${assetName}.tmp-${randomUUID()}`);
  const tmpExtractDir = path.join(parentDir, `.simulator.extract-${randomUUID()}`);
  let extractMovedToTarget = false;

  try {
    log(`Downloading ${assetName} from ${assetUrl}...`);
    const archiveTimeoutMs = opts.archiveTimeoutMs ?? DEFAULT_ARCHIVE_TIMEOUT_MS;
    const { response: assetRes, scoped: archiveScoped } = await fetchWithTimeout(
      fetchFn,
      assetUrl,
      archiveTimeoutMs,
      opts.signal,
    );
    let actualSha256: string;
    try {
      ({ sha256: actualSha256 } = await streamResponseToFileAndHash(
        assetRes,
        tmpZipPath,
        assetUrl,
        archiveTimeoutMs,
        opts.signal,
        archiveScoped,
      ));
    } finally {
      archiveScoped.dispose();
    }

    if (actualSha256 !== expectedSha256) {
      throw DeviceError.command(
        `SHA-256 mismatch for ${assetName} (${assetUrl}): expected ${expectedSha256}, got ${actualSha256}.`,
      );
    }
    log(`Verified SHA-256 (${actualSha256.slice(0, 16)}...) for ${assetName}.`);

    log(`Extracting ${assetName} to ${redactedTarget}...`);
    await fsp.mkdir(tmpExtractDir, { recursive: true });
    await extractZipSafely(tmpZipPath, tmpExtractDir, homeDir, {
      execFile: execFileFn,
      platform: opts.platform,
      signal: opts.signal,
      timeoutMs: opts.extractTimeoutMs,
    });

    const xctestrunFileName = await findExtractedXctestrun(tmpExtractDir);
    if (!(await hasSimulatorRunnerApp(tmpExtractDir))) {
      throw DeviceError.command(
        `Downloaded archive ${assetName} (${assetUrl}) is missing TeaHelperUITests-Runner.app after extraction.`,
      );
    }

    try {
      await fsp.rm(targetDir, { recursive: true, force: true });
      await fsp.rename(tmpExtractDir, targetDir);
      extractMovedToTarget = true;
    } catch (err) {
      throw DeviceError.command(
        `Failed to install extracted simulator helper into ${redactedTarget}: ${redactInText(err instanceof Error ? err.message : String(err), homeDir)}`,
      );
    }

    const productsDir = path.join(targetDir, "Build", "Products");
    return {
      xctestrunPath: xctestrunFileName ? path.join(productsDir, xctestrunFileName) : "",
      cacheDir: targetDir,
      productsDir,
      version,
      sha256: actualSha256,
      assetUrl,
    };
  } finally {
    await fsp.rm(tmpZipPath, { force: true }).catch((err: unknown) => {
      void err;
    });
    if (!extractMovedToTarget) {
      await fsp.rm(tmpExtractDir, { recursive: true, force: true }).catch((err: unknown) => {
        void err;
      });
    }
  }
}
