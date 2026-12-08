import { spawn as nodeSpawn } from "node:child_process";

export const DEFAULT_USER_INPUT_DEBOUNCE_MS = 1000;
export const MAX_BUFFERED_USER_INTERACTIONS = 64;
const MAX_PARTIAL_LINE_CHARS = 4096;
const STOP_SIGKILL_GRACE_MS = 500;

export interface SpawnedInputProcess {
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  stdout?: (NodeJS.ReadableStream & { unref?: () => void; destroy?: () => void }) | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
  on?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  once?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
}

export type InputProcessSpawner = (
  command: string,
  args: readonly string[],
  opts: { stdio: ["ignore", "pipe", "ignore"] },
) => SpawnedInputProcess;

export interface BufferedUserInteraction {
  hostEpochMs: number;
  detail: string;
}

const TOUCH_KEY_CODES = new Set([
  "BTN_TOUCH",
  "BTN_LEFT",
  "BTN_STYLUS",
]);

const MANUAL_PHYSICAL_KEY_CODES = new Set([
  "KEY_BACK",
  "KEY_HOME",
  "KEY_HOMEPAGE",
  "KEY_MENU",
  "KEY_APPSELECT",
  "KEY_RECENT",
  "KEY_POWER",
  "KEY_SLEEP",
  "KEY_WAKEUP",
  "KEY_SEARCH",
  "KEY_CAMERA",
  "KEY_VOLUMEUP",
  "KEY_VOLUMEDOWN",
  "KEY_MUTE",
  "KEY_ENTER",
  "KEY_KPENTER",
  "KEY_BACKSPACE",
  "KEY_DELETE",
  "KEY_ESC",
  "KEY_TAB",
  "KEY_SPACE",
  "KEY_UP",
  "KEY_DOWN",
  "KEY_LEFT",
  "KEY_RIGHT",
]);

const KEY_LABEL_OVERRIDES: Record<string, string> = {
  KEY_HOMEPAGE: "home",
  KEY_APPSELECT: "recents",
  KEY_RECENT: "recents",
  KEY_VOLUMEUP: "volume_up",
  KEY_VOLUMEDOWN: "volume_down",
  KEY_KPENTER: "enter",
};

const GETEVENT_LINE_RE =
  /^(?:\[\s*\d+(?:\.\d+)?\]\s+)?(?:\/\S+:\s+)?(EV_[A-Z0-9_]+)\s+([A-Z0-9_]+)\s+(\S+)$/;
const ALPHANUMERIC_KEY_RE = /^KEY_[A-Z0-9]$/;
const HEX_VALUE_RE = /^[0-9a-f]+$/i;
const RELEASE_TRACKING_ID_RE = /^(?:f+|-1)$/i;

function normalizeKeyLabel(code: string): string {
  const override = KEY_LABEL_OVERRIDES[code];
  if (override) return override;
  return code.startsWith("KEY_") ? code.slice(4).toLowerCase() : code.toLowerCase();
}

/**
 * Parse a single labeled `getevent -l` line into a concise manual user-interaction detail.
 * Returns null for non-event headers, move/release/sync noise, switches, haptics, and unknown sensor keys.
 */
export function parseGeteventLine(rawLine: string): string | null {
  const line = rawLine.trim();
  if (!line) return null;
  const match = GETEVENT_LINE_RE.exec(line);
  if (!match) return null;

  const type = match[1]!;
  const code = match[2]!;
  const value = match[3]!;

  if (type === "EV_KEY") {
    if (value !== "DOWN" && value !== "00000001") {
      return null;
    }
    if (TOUCH_KEY_CODES.has(code)) {
      return "touch";
    }
    if (MANUAL_PHYSICAL_KEY_CODES.has(code) || ALPHANUMERIC_KEY_RE.test(code)) {
      return `key (${normalizeKeyLabel(code)})`;
    }
    return null;
  }

  if (type === "EV_ABS" && code === "ABS_MT_TRACKING_ID") {
    if (RELEASE_TRACKING_ID_RE.test(value)) {
      return null;
    }
    if (HEX_VALUE_RE.test(value)) {
      return "touch";
    }
    return null;
  }

  return null;
}

export interface AndroidUserInputMonitorOptions {
  adb: string;
  serial: string;
  spawn?: InputProcessSpawner;
  nowMs?: () => number;
  debounceMs?: number;
  maxBuffered?: number;
}

/**
 * Passively monitors physical user input on an Android device via `adb shell getevent -l`.
 * TEA's own AccessibilityService and `adb shell input` actions inject in userspace and do not write
 * to `/dev/input/event*`, so this stream only observes manual physical touch and hardware key input.
 */
export class AndroidUserInputMonitor {
  private readonly nowMs: () => number;
  private readonly debounceMs: number;
  private readonly maxBuffered: number;
  private readonly buffer: BufferedUserInteraction[] = [];
  private proc: SpawnedInputProcess | null = null;
  private partialLine = "";
  private lastRecordedDetail: string | null = null;
  private lastRecordedAtMs = -Infinity;
  private stopped = false;

  constructor(opts: AndroidUserInputMonitorOptions) {
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_USER_INPUT_DEBOUNCE_MS);
    this.maxBuffered = Math.max(1, opts.maxBuffered ?? MAX_BUFFERED_USER_INTERACTIONS);

    const spawnFn: InputProcessSpawner =
      opts.spawn ??
      ((command, args, spawnOpts) =>
        nodeSpawn(command, args, spawnOpts) as unknown as SpawnedInputProcess);

    let proc: SpawnedInputProcess;
    try {
      proc = spawnFn(opts.adb, ["-s", opts.serial, "shell", "getevent", "-l"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      this.stopped = true;
      return;
    }

    this.proc = proc;
    proc.unref?.();
    proc.on?.("error", () => {
      // Best-effort passive monitor: degrade silently if getevent cannot start.
      if (this.proc === proc) {
        this.proc = null;
      }
    });
    proc.on?.("exit", () => {
      if (this.proc === proc) {
        this.proc = null;
      }
    });

    const stdout = proc.stdout;
    if (stdout) {
      stdout.unref?.();
      stdout.on("data", (chunk: Buffer | string) => {
        if (this.stopped) return;
        this.ingestChunk(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      });
      stdout.on("error", () => {
        // Ignore stream errors on teardown.
      });
    }
  }

  private ingestChunk(chunk: string): void {
    if (!chunk) return;
    const combined = this.partialLine + chunk;
    const lines = combined.split(/\r?\n/);
    const tail = lines.pop() ?? "";
    this.partialLine = tail.length > MAX_PARTIAL_LINE_CHARS ? "" : tail;
    for (const line of lines) {
      const detail = parseGeteventLine(line);
      if (detail !== null) {
        this.record(detail, this.nowMs());
      }
    }
  }

  private record(detail: string, hostEpochMs: number): void {
    if (
      this.debounceMs > 0 &&
      this.lastRecordedDetail === detail &&
      hostEpochMs - this.lastRecordedAtMs < this.debounceMs
    ) {
      return;
    }
    this.lastRecordedDetail = detail;
    this.lastRecordedAtMs = hostEpochMs;
    this.buffer.push({ hostEpochMs, detail });
    if (this.buffer.length > this.maxBuffered) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffered);
    }
  }

  drain(): BufferedUserInteraction[] {
    if (this.buffer.length === 0) return [];
    return this.buffer.splice(0, this.buffer.length);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.buffer.length = 0;
    this.partialLine = "";
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.stdout?.destroy?.();
    } catch {
      // Best-effort stream teardown
    }
    const isExited = () => proc.exitCode != null || proc.signalCode != null;
    if (isExited()) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Best-effort cleanup
    }
    if (isExited()) return;
    const timer = setTimeout(() => {
      if (!isExited()) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Best-effort forced cleanup
        }
      }
    }, STOP_SIGKILL_GRACE_MS);
    timer.unref?.();
    proc.once?.("exit", () => {
      clearTimeout(timer);
    });
  }
}
