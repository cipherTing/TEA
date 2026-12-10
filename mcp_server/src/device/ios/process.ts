import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import net from "node:net";
import { currentAbortSignal, isAbortLikeError } from "../../abort.js";
import { DeviceError } from "../types.js";

const RUNNER_SIGKILL_GRACE_MS = 2000;

export interface IosSpawnedProcess {
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  once?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  removeListener?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
}

export interface ExecFileOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  input?: string | Buffer;
  encoding?: "utf8" | "buffer";
  signal?: AbortSignal;
}

export interface ExecFileResult {
  success: boolean;
  stdout: string | Buffer;
  stderr: string;
}

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: "ignore" | "pipe" | Array<"ignore" | "pipe">;
}

export function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: ExecFileOptions = {},
): Promise<ExecFileResult> {
  const signal = opts.signal ?? currentAbortSignal();
  if (signal?.aborted) {
    return Promise.reject(DeviceError.timeout("Device command cancelled."));
  }
  const timeoutMs = opts.timeout ?? 15_000;
  const encoding = opts.encoding ?? "utf8";
  return new Promise<ExecFileResult>((resolve, reject) => {
    const child = nodeExecFile(
      file,
      [...args],
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        encoding: encoding === "buffer" ? "buffer" : "utf8",
        signal,
      },
      (error, stdout, stderr) => {
        const stderrText = Buffer.isBuffer(stderr)
          ? stderr.toString("utf8")
          : (stderr ?? "");
        if (error) {
          if (signal?.aborted || isAbortLikeError(error)) {
            reject(DeviceError.timeout("Device command cancelled."));
            return;
          }
          const errAny = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string;
          };
          if (errAny.killed && errAny.signal === "SIGKILL") {
            reject(
              DeviceError.timeout(`Command ${file} timed out after ${timeoutMs} ms.`),
            );
            return;
          }
          if (typeof errAny.code === "number") {
            resolve({
              success: false,
              stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
              stderr: stderrText,
            });
            return;
          }
          reject(new Error(error.message));
          return;
        }
        resolve({
          success: true,
          stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
          stderr: stderrText,
        });
      },
    );
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

export function defaultSpawn(
  command: string,
  args: readonly string[],
  opts?: SpawnOptions,
): IosSpawnedProcess {
  return nodeSpawn(command, [...args], {
    cwd: opts?.cwd,
    env: opts?.env,
    stdio: opts?.stdio ?? ["ignore", "pipe", "pipe"],
  }) as IosSpawnedProcess;
}

export async function defaultAllocatePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate loopback TCP port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export function terminateRunner(proc: IosSpawnedProcess | undefined): void {
  if (!proc) return;
  if (proc.exitCode !== null && proc.exitCode !== undefined) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // Best-effort cleanup
  }
  if (proc.exitCode !== null && proc.exitCode !== undefined) return;
  const timer = setTimeout(() => {
    if (proc.exitCode == null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Best-effort forced cleanup
      }
    }
  }, RUNNER_SIGKILL_GRACE_MS);
  timer.unref?.();
  proc.once?.("exit", () => {
    clearTimeout(timer);
  });
}

export function asTextOutput(val: string | Buffer): string {
  return Buffer.isBuffer(val) ? val.toString("utf8") : val;
}

export function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== "object" || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

export function nonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function execFailureDetail(out: ExecFileResult, fallback: string): string {
  const err = out.stderr.trim();
  if (err) return err;
  const std = asTextOutput(out.stdout).trim();
  return std || fallback;
}
