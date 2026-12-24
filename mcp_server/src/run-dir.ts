import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { TeaError } from "./errors.js";
import type { MethodTraceType } from "./protocol/method-specs.js";
import type { TargetPlatform } from "./protocol/schemas.js";
import type { EventKind } from "./timeline.js";

export interface SessionStartTraceEntry {
  readonly type: "session_start";
  readonly session_id: string;
  readonly goal: string;
  readonly platform?: TargetPlatform;
  readonly device?: string;
  readonly app?: string | null;
  readonly page?: string | null;
  readonly vision_config_status?: string;
  readonly vision_config_missing?: readonly string[];
  readonly vision_config_invalid?: readonly string[];
  readonly hardware_keyboard_connected?: boolean | null;
  readonly replaced_run_dir?: string;
  readonly warnings?: readonly string[];
}

export interface RunCodeStartTraceEntry {
  readonly type: "run_code_start";
  readonly run_code_id: number;
  readonly description: string;
  readonly timeout_ms: number;
  readonly code: string;
}

export interface MethodTraceEntry {
  readonly type: MethodTraceType;
  readonly run_code_id?: number;
  readonly op: string;
  readonly args?: unknown;
  readonly app?: string | null;
  readonly page?: string | null;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly shot?: string;
  readonly tree?: string;
  readonly delayed_ms?: number;
  readonly queue_wait_ms?: number;
  readonly warning?: string;
  readonly result?: unknown;
  readonly error_code?: string;
  readonly error_msg?: string;
}

export interface DeviceEventTraceEntry {
  readonly type: "event";
  readonly run_code_id?: number;
  readonly event_epoch_ms: number;
  readonly kind: EventKind;
  readonly pkg: string | null;
  readonly component: string | null;
  readonly detail: string;
  readonly log?: string;
}

export interface RunCodeEndTraceEntry {
  readonly type: "run_code_end";
  readonly run_code_id: number;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly repl_state: "preserved" | "cleared";
  readonly inspected_text?: readonly string[];
  readonly inspected_images?: readonly string[];
  readonly reminders?: readonly string[];
  readonly error?: string;
}

export interface ToolTraceEntry {
  readonly type: "tool";
  readonly op: string;
  readonly ok: boolean;
  readonly platform?: TargetPlatform;
  readonly requested_platform?: TargetPlatform;
}

export interface SessionEndTraceEntry {
  readonly type: "session_end";
  readonly reason: string;
  readonly note?: string;
  readonly warning?: string;
}

export type RunTraceEntry =
  | SessionStartTraceEntry
  | RunCodeStartTraceEntry
  | MethodTraceEntry
  | DeviceEventTraceEntry
  | RunCodeEndTraceEntry
  | ToolTraceEntry
  | SessionEndTraceEntry;

export interface SavedRunFile {
  readonly absPath: string;
  readonly relPath: string;
  readonly runRelPath: string;
}

interface TreeWrite {
  file: SavedRunFile;
  status: "pending" | "saved" | "failed";
}

function localDateString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatLocalIsoTimestamp(date: Date = new Date(), includeMs = false): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const msPart = includeMs ? `.${pad(date.getMilliseconds(), 3)}` : "";
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${msPart}`
  );
}

function randomHex5Bytes(): string {
  return randomBytes(5).toString("hex");
}

function sanitizeTag(raw: string, fallback: string): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
}

function resolveShotExtension(format: string): "png" | "webp" | "jpg" {
  const lower = format.toLowerCase();
  if (lower === "png") return "png";
  if (lower === "webp") return "webp";
  return "jpg";
}

export class RunDir {
  readonly workspaceRoot: string;
  readonly relative: string;
  readonly runId: string;
  readonly startedAt: string;
  private readonly startedAtMs: number;
  private traceSeq = 0;
  private shotSeq = 0;
  private treeSeq = 0;
  private lastTree?: TreeWrite;
  private crashSeq = 0;
  private anrSeq = 0;
  private watchdogSeq = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly writeErrors: unknown[] = [];

  private constructor(workspaceRoot: string, relative: string) {
    this.workspaceRoot = workspaceRoot;
    this.relative = relative;
    this.runId = path.posix.basename(relative);
    this.startedAtMs = Date.now();
    this.startedAt = formatLocalIsoTimestamp(new Date(this.startedAtMs));
  }

  elapsedSeconds(nowMs: number = Date.now()): number {
    return Math.round(Math.max(0, nowMs - this.startedAtMs) / 100) / 10;
  }

  static resolveRoot(rawPath: string): string {
    if (!path.isAbsolute(rawPath)) {
      throw TeaError.failure(
        "invalid_argument",
        `workspace_root must be an existing absolute directory: ${rawPath}`,
      );
    }
    try {
      if (!statSync(rawPath).isDirectory()) {
        throw TeaError.failure(
          "invalid_argument",
          `workspace_root must be an existing absolute directory: ${rawPath}`,
        );
      }
      return realpathSync(rawPath);
    } catch (err) {
      if (err instanceof TeaError) throw err;
      throw TeaError.failure(
        "invalid_argument",
        `workspace_root must be an existing absolute directory: ${rawPath}`,
        { cause: err },
      );
    }
  }

  static create(
    workspaceRoot: string,
    date = new Date(),
    nextIdHex: () => string = randomHex5Bytes,
  ): RunDir {
    const resolvedRoot = RunDir.resolveRoot(workspaceRoot);
    const runsDir = path.join(resolvedRoot, "runs");
    mkdirSync(runsDir, { recursive: true });
    if (realpathSync(runsDir) !== runsDir) {
      throw TeaError.failure("invalid_argument", "runs/ must be a directory in workspace_root");
    }

    const dateStr = localDateString(date);
    let relative = "";
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const suffix = nextIdHex().toLowerCase().slice(0, 10);
      const rel = path.posix.join("runs", `${dateStr}-${suffix}`);
      const abs = path.join(resolvedRoot, rel);
      try {
        mkdirSync(abs);
        relative = rel;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          continue;
        }
        throw err;
      }
    }
    if (!relative) {
      throw TeaError.command("Could not allocate unique run directory.");
    }

    const run = new RunDir(resolvedRoot, relative);
    try {
      mkdirSync(run.shotsPath());
      mkdirSync(run.treesPath());
      mkdirSync(run.logsPath());
    } catch (err) {
      try {
        rmSync(run.absPath(), { recursive: true, force: true });
      } catch {
        // Best-effort rollback of freshly created run directory.
      }
      throw TeaError.command(
        `Cannot initialize ${run.relative} subdirectories: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    return run;
  }

  absPath(): string {
    return path.join(this.workspaceRoot, this.relative);
  }

  shotsPath(): string {
    return path.join(this.absPath(), "shots");
  }

  treesPath(): string {
    return path.join(this.absPath(), "trees");
  }

  logsPath(): string {
    return path.join(this.absPath(), "logs");
  }

  tracePath(): string {
    return path.join(this.absPath(), "trace.jsonl");
  }

  shotsRelPath(): string {
    return `${this.relative}/shots`;
  }

  treesRelPath(): string {
    return `${this.relative}/trees`;
  }

  logsRelPath(): string {
    return `${this.relative}/logs`;
  }

  traceRelPath(): string {
    return `${this.relative}/trace.jsonl`;
  }

  notice(): string {
    return [
      `Run directory: ${this.relative}`,
      `Trace log: ${this.traceRelPath()}`,
      `Screenshots directory: ${this.shotsRelPath()}`,
      `UI trees directory: ${this.treesRelPath()}`,
      `Logs directory: ${this.logsRelPath()}`,
      `All MCP calls, device events, captured screenshots, UI tree snapshots, and diagnostic logs are recorded here and preserved after landing (not deleted). Write the final report to ${this.relative}/result.md referencing shots/..., trees/..., and logs/... directly.`,
    ].join("\n");
  }

  private enqueueWrite(op: () => Promise<void>): void {
    this.writeQueue = this.writeQueue.then(op).catch((err: unknown) => {
      this.writeErrors.push(err);
    });
  }

  /** Waits for all queued async file writes to settle without consuming/throwing unrelated errors. */
  async waitForWrites(): Promise<void> {
    let snapshot: Promise<void>;
    do {
      snapshot = this.writeQueue;
      await snapshot;
    } while (snapshot !== this.writeQueue);
  }

  /** Waits for all queued async file writes to settle and surfaces any write errors. */
  async flush(): Promise<void> {
    await this.waitForWrites();

    if (this.writeErrors.length > 0) {
      const errors = this.writeErrors.splice(0);
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, `Failed to flush ${errors.length} run directory write(s).`);
    }
  }

  saveShot(bytes: Uint8Array, format: string, tag: string): SavedRunFile {
    this.shotSeq += 1;
    const safeTag = sanitizeTag(tag, "shot");
    const ext = resolveShotExtension(format);
    const fileName = `${String(this.shotSeq).padStart(4, "0")}-${safeTag}.${ext}`;
    const absPath = path.join(this.shotsPath(), fileName);
    this.enqueueWrite(() => writeFile(absPath, bytes));
    return {
      absPath,
      relPath: path.posix.join(this.relative, "shots", fileName),
      runRelPath: path.posix.join("shots", fileName),
    };
  }

  saveTree(content: string, tag = "uitree", reuse?: SavedRunFile): SavedRunFile {
    const previous = this.lastTree;
    if (previous && previous.file === reuse) {
      if (previous.status === "saved" && existsSync(previous.file.absPath)) return previous.file;
      if (previous.status === "pending") {
        // Share the reserved path, but give the duplicate its own turn in the
        // queue if the first write fails or its file disappears meanwhile.
        this.enqueueWrite(() => this.writeTree(previous, content));
        return previous.file;
      }
    }
    this.treeSeq += 1;
    const safeTag = sanitizeTag(tag, "uitree");
    const fileName = `${String(this.treeSeq).padStart(4, "0")}-${safeTag}.txt`;
    const file = {
      absPath: path.join(this.treesPath(), fileName),
      relPath: path.posix.join(this.relative, "trees", fileName),
      runRelPath: path.posix.join("trees", fileName),
    };
    // Reserve synchronously in submission order. Late completions mutate
    // their own entry and can never replace a newer reservation.
    const entry: TreeWrite = { file, status: "pending" };
    this.lastTree = entry;
    this.enqueueWrite(() => this.writeTree(entry, content));
    return file;
  }

  private async writeTree(entry: TreeWrite, content: string): Promise<void> {
    if (entry.status === "saved" && existsSync(entry.file.absPath)) return;
    entry.status = "pending";
    try {
      await writeFile(entry.file.absPath, content, "utf8");
      entry.status = "saved";
    } catch (err) {
      entry.status = "failed";
      throw err;
    }
  }

  private allocateLogFile(prefix: string, seq: number): SavedRunFile {
    const fileName = `${prefix}-${String(seq).padStart(4, "0")}.log`;
    return {
      absPath: path.join(this.logsPath(), fileName),
      relPath: path.posix.join(this.relative, "logs", fileName),
      runRelPath: path.posix.join("logs", fileName),
    };
  }

  saveCrashLog(content: string): SavedRunFile {
    this.crashSeq += 1;
    const paths = this.allocateLogFile("crash", this.crashSeq);
    this.enqueueWrite(() => writeFile(paths.absPath, content, "utf8"));
    return paths;
  }

  saveAnrLog(content: string): SavedRunFile {
    this.anrSeq += 1;
    const paths = this.allocateLogFile("anr", this.anrSeq);
    this.enqueueWrite(() => writeFile(paths.absPath, content, "utf8"));
    return paths;
  }

  saveWatchdogLog(content: string): SavedRunFile {
    this.watchdogSeq += 1;
    const paths = this.allocateLogFile("watchdog", this.watchdogSeq);
    this.enqueueWrite(() => writeFile(paths.absPath, content, "utf8"));
    return paths;
  }

  appendTrace(entry: RunTraceEntry): void {
    const nextSeq = this.traceSeq + 1;
    const now = Date.now();
    const elapsedMs = Math.max(0, now - this.startedAtMs);
    const record = {
      ...entry,
      seq: nextSeq,
      ts: formatLocalIsoTimestamp(new Date(now), true),
      elapsed_ms: elapsedMs,
    };
    const line = `${JSON.stringify(record)}\n`;
    this.traceSeq = nextSeq;
    this.enqueueWrite(() => appendFile(this.tracePath(), line, "utf8"));
  }
}
