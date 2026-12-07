import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export type RunTraceEntryType =
  | "session_start"
  | "run_code_start"
  | "action"
  | "observe"
  | "vision"
  | "map"
  | "event"
  | "run_code_end"
  | "tool"
  | "session_end";

export interface RunTraceEntry {
  type: RunTraceEntryType;
  [key: string]: unknown;
}

export interface SavedRunFile {
  absPath: string;
  relPath: string;
  runRelPath: string;
}

function localDateString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatLocalIsoTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const tzH = pad(Math.floor(absMin / 60));
  const tzM = pad(absMin % 60);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${tzH}:${tzM}`
  );
}

function randomHex5Bytes(): string {
  return randomBytes(5).toString("hex");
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
  private crashSeq = 0;
  private anrSeq = 0;
  private watchdogSeq = 0;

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
      throw new Error(`workspace_root must be an existing absolute directory: ${rawPath}`);
    }
    try {
      if (!statSync(rawPath).isDirectory()) {
        throw new Error(`workspace_root must be an existing absolute directory: ${rawPath}`);
      }
      return realpathSync(rawPath);
    } catch {
      throw new Error(`workspace_root must be an existing absolute directory: ${rawPath}`);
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
      throw new Error("runs/ must be a directory in workspace_root");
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
      throw new Error("Could not allocate unique run directory.");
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
        // Ignore rollback cleanup failure
      }
      throw new Error(
        `Cannot initialize ${run.relative} subdirectories: ${err instanceof Error ? err.message : String(err)}`,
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

  saveShot(bytes: Uint8Array, format: string, tag: string): SavedRunFile {
    this.shotSeq += 1;
    const safeTag =
      tag
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "shot";
    const ext = format.toLowerCase() === "png" ? "png" : "jpg";
    const fileName = `${String(this.shotSeq).padStart(4, "0")}-${safeTag}.${ext}`;
    mkdirSync(this.shotsPath(), { recursive: true });
    const absPath = path.join(this.shotsPath(), fileName);
    writeFileSync(absPath, bytes);
    return {
      absPath,
      relPath: path.posix.join(this.relative, "shots", fileName),
      runRelPath: path.posix.join("shots", fileName),
    };
  }

  saveTree(content: string, tag = "uitree"): SavedRunFile {
    this.treeSeq += 1;
    const safeTag =
      tag
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "uitree";
    const fileName = `${String(this.treeSeq).padStart(4, "0")}-${safeTag}.txt`;
    mkdirSync(this.treesPath(), { recursive: true });
    const absPath = path.join(this.treesPath(), fileName);
    writeFileSync(absPath, content, "utf8");
    return {
      absPath,
      relPath: path.posix.join(this.relative, "trees", fileName),
      runRelPath: path.posix.join("trees", fileName),
    };
  }

  private allocateLogFile(prefix: string, seq: number): SavedRunFile {
    mkdirSync(this.logsPath(), { recursive: true });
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
    writeFileSync(paths.absPath, content, "utf8");
    return paths;
  }

  saveAnrLog(content: string): SavedRunFile {
    this.anrSeq += 1;
    const paths = this.allocateLogFile("anr", this.anrSeq);
    writeFileSync(paths.absPath, content, "utf8");
    return paths;
  }

  saveWatchdogLog(content: string): SavedRunFile {
    this.watchdogSeq += 1;
    const paths = this.allocateLogFile("watchdog", this.watchdogSeq);
    writeFileSync(paths.absPath, content, "utf8");
    return paths;
  }

  appendTrace(entry: RunTraceEntry): void {
    this.traceSeq += 1;
    const now = Date.now();
    const elapsedMs = Math.max(0, now - this.startedAtMs);
    const record = {
      seq: this.traceSeq,
      ts: new Date(now).toISOString(),
      elapsed_ms: elapsedMs,
      ...entry,
    };
    mkdirSync(this.absPath(), { recursive: true });
    appendFileSync(this.tracePath(), `${JSON.stringify(record)}\n`, "utf8");
  }
}
