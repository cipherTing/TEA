import { isPlainObject } from "../abort.js";
import type { AppInfo } from "../app-info.js";
import { TeaError } from "../errors.js";
import type { TimelineEvent } from "../timeline.js";
import { HELPER_PKG, normalizeComponent } from "./android-logcat.js";
import { parseJsonObject } from "./process.js";
import { type DisplayMetrics, type UiSignals, emptyUiSignals } from "./types.js";

export function parseAndroidPingMetrics(raw: string): DisplayMetrics | null {
  const parsed = parseJsonObject(raw);
  if (parsed?.ok !== true) return null;
  const { width, height } = parsed;
  if (
    typeof width !== "number" ||
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    typeof height !== "number" ||
    !Number.isSafeInteger(height) ||
    height <= 0
  ) {
    return null;
  }
  return { width, height };
}

export function parseUiSignals(raw: string): UiSignals {
  const parsed = parseJsonObject(raw);
  if (parsed?.ok !== true) return emptyUiSignals();

  const nowEpochMs =
    typeof parsed.now_epoch_ms === "number" && parsed.now_epoch_ms > 0
      ? Math.trunc(parsed.now_epoch_ms)
      : null;
  const keyboardVisible =
    typeof parsed.keyboard_visible === "boolean" ? parsed.keyboard_visible : null;
  const events: TimelineEvent[] = [];

  if (Array.isArray(parsed.events)) {
    for (const item of parsed.events) {
      if (!isPlainObject(item) || typeof item.kind !== "string") continue;
      const rawEpoch =
        typeof item.epoch_ms === "number" && item.epoch_ms > 0
          ? Math.trunc(item.epoch_ms)
          : (nowEpochMs ?? 0);
      const rawPkg = typeof item.pkg === "string" ? item.pkg.trim() : "";
      if (rawPkg === HELPER_PKG) continue;
      const pkg = rawPkg || null;
      const text = typeof item.text === "string" ? item.text.trim() : "";

      switch (item.kind) {
        case "toast":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "toast",
              pkg,
              component: null,
              pid: null,
              detail: `"${text}"`,
            });
          }
          break;
        case "notification":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "notification",
              pkg,
              component: null,
              pid: null,
              detail: pkg ? `[${pkg}] "${text}"` : `"${text}"`,
            });
          }
          break;
        case "window_changed":
          if (text) {
            const rawCls = (text.split(' ("')[0] ?? text).trim();
            const norm = pkg ? normalizeComponent(`${pkg}/${rawCls}`) : null;
            const component = norm ? norm[1] : rawCls;
            events.push({
              epochMs: rawEpoch,
              kind: "window_changed",
              pkg,
              component,
              pid: null,
              detail: text,
            });
          }
          break;
        case "keyboard_shown":
          events.push({
            epochMs: rawEpoch,
            kind: "keyboard_shown",
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
        case "keyboard_hidden":
          events.push({
            epochMs: rawEpoch,
            kind: "keyboard_hidden",
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
        default:
          break;
      }
    }
  }

  return { nowEpochMs, keyboardVisible, events };
}

export function hasAppListPermission(dump: string): boolean {
  return dump
    .split(/\r?\n/)
    .some((l) => l.trim() === "+ permission:com.android.permission.GET_INSTALLED_APPS");
}

export function hasXiaomiAppListPermission(dump: string): boolean {
  const lines = dump.split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === "+ permission:com.android.permission.GET_INSTALLED_APPS") {
      return lines[i + 1] === "package:com.lbe.security.miui";
    }
  }
  return false;
}

export function xiaomiAppListAllowed(output: string): boolean {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const op = line.startsWith("Uid mode: ") ? line.slice("Uid mode: ".length) : line;
    let value: string | null = null;
    if (op.startsWith("MIUIOP(10022):")) {
      value = op.slice("MIUIOP(10022):".length);
    } else if (op.startsWith("Default mode:")) {
      value = op.slice("Default mode:".length);
    }
    if (value !== null) {
      const policy = (value.split(";")[0] ?? "").trim();
      if (policy === "allow") return true;
      if (
        policy === "ask" ||
        policy === "ignore" ||
        policy === "deny" ||
        policy === "errored" ||
        policy === "default" ||
        policy === "foreground"
      ) {
        return false;
      }
      break;
    }
  }
  throw new Error(`Could not read TEA Helper's application-list permission: ${output.trim()}`);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

const RECORD_PKG_RE = /^[A-Za-z0-9._-]+$/;
const RECORD_ACT_RE = /^[A-Za-z0-9._$-]+$/;

function extractComponentFromBracedRecord(
  line: string,
  marker: string,
  boundedBySingleClose = true,
): string | null {
  const start = line.indexOf(marker);
  if (start < 0) return null;
  const tail = line.slice(start + marker.length);
  const close = boundedBySingleClose ? tail.indexOf("}") : -1;
  const scope = close >= 0 ? tail.slice(0, close) : tail;
  for (const rawField of scope.split(/\s+/)) {
    const field = rawField.replace(/^[{[]+/, "").replace(/[}\]]+$/, "");
    const slash = field.indexOf("/");
    if (slash <= 0) continue;
    const pkg = field.slice(0, slash);
    const act = field.slice(slash + 1);
    if (!RECORD_PKG_RE.test(pkg) || !RECORD_ACT_RE.test(act) || act === ".") {
      continue;
    }
    const normAct = act.startsWith(".") ? `${pkg}${act}` : act;
    return `${pkg}/${normAct}`;
  }
  return null;
}

export function parseFocusedActivity(dump: string): string | null {
  const lines = dump.split(/\r?\n/);

  for (const rawLine of lines) {
    if (!rawLine.includes("mFocusedApp=")) continue;
    const match =
      extractComponentFromBracedRecord(rawLine, "ActivityRecord{") ??
      extractComponentFromBracedRecord(rawLine, "AppWindowToken{", false);
    if (match) return match;
  }

  for (const rawLine of lines) {
    if (!rawLine.includes("mCurrentFocus=")) continue;
    const match = extractComponentFromBracedRecord(rawLine, "Window{");
    if (match) return match;
  }

  return null;
}

const COMPONENT_LINE_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._$-]+$/;

export function parseQueriedLaunchers(raw: string, filterPkg?: string): Map<string, string[]> {
  const byPkg = new Map<string, string[]>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!COMPONENT_LINE_RE.test(line)) continue;
    const slash = line.indexOf("/");
    const pkg = line.slice(0, slash);
    if (filterPkg !== undefined && pkg !== filterPkg) continue;
    const list = byPkg.get(pkg) ?? [];
    if (!list.includes(line)) {
      list.push(line);
      byPkg.set(pkg, list);
    }
  }
  return byPkg;
}

export function resolveExplicitEntryComponent(pkg: string, rawEntry: string): string {
  const trimmed = rawEntry.trim();
  if (!trimmed) {
    throw new Error("entry must not be empty.");
  }
  const slash = trimmed.indexOf("/");
  if (slash >= 0) {
    const entryPkg = trimmed.slice(0, slash);
    const entryClass = trimmed.slice(slash + 1);
    if (entryPkg !== pkg) {
      throw new Error(
        `entry ${JSON.stringify(trimmed)} does not belong to package ${JSON.stringify(pkg)}.`,
      );
    }
    if (!/^[A-Za-z0-9._$-]+$/.test(entryClass)) {
      throw new Error(`Invalid entry component ${JSON.stringify(trimmed)}.`);
    }
    return `${pkg}/${entryClass}`;
  }
  if (!/^[A-Za-z0-9._$-]+$/.test(trimmed)) {
    throw new Error(`Invalid entry component ${JSON.stringify(trimmed)}.`);
  }
  return `${pkg}/${trimmed}`;
}

export function installedApps(
  raw: string,
  labels: ReadonlyMap<string, string>,
  entriesByPkg?: ReadonlyMap<string, string[]>,
): AppInfo[] {
  const packages = new Set<string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith("package:")) {
      throw TeaError.command("Device returned an invalid application inventory.");
    }
    const pkg = line.slice("package:".length).trim();
    if (!pkg || /\s/.test(pkg)) {
      throw TeaError.command("Device returned an invalid application inventory.");
    }
    packages.add(pkg);
  }
  return [...packages].sort().map((pkg) => {
    const entries = entriesByPkg?.get(pkg);
    return {
      appId: pkg,
      name: labels.get(pkg) ?? null,
      ...(entries && entries.length >= 2 ? { entries } : {}),
    };
  });
}

export function validAppId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    (value === "android" || value.includes(".")) &&
    /^[A-Za-z][A-Za-z0-9._-]*$/.test(value)
  );
}

type AndroidAction = "start" | "stop" | "broadcast" | "monkey" | "permission";

// Only parse diagnostic records. Intent echoes, component names and callback data
// may contain arbitrary text, including "Error:" and "Exception".
export function androidActionError(action: AndroidAction, output: string): string | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const failure = lines.find(
    (line) =>
      /^(?:Error:|(?:[\w$.]+\.)?\w*Exception:|Permission (?:Denial|denied)\b)/i.test(line) ||
      (action === "start" &&
        /^(?:Error type \d+|Unable to resolve\b|Activity not started\b)/i.test(line)) ||
      (action === "monkey" &&
        /^(?:\*\*\s*)?(?:No activities found|Monkey aborted)\b/i.test(line)) ||
      (action === "permission" && /^(?:Unknown operation|Operation not allowed)\b/i.test(line)),
  );
  if (failure || lines.some((line) => /^Exception occurred while executing\b/.test(line))) {
    return lines
      .filter((line) => line && !/^(?:Starting|Broadcasting): Intent\b/.test(line))
      .join("\n");
  }
  if (action === "start") {
    const status = lines.find((line) => /^Status:/i.test(line));
    if (status && !/^Status:\s*ok$/i.test(status)) {
      if (/^Status:\s*timeout$/i.test(status))
        throw TeaError.timeout(`Activity launch wait timed out. ${status}`);
      return status;
    }
  }
  return null;
}
