import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function repoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

export function resolveAdb(): string {
  const explicit = process.env.TEA_ADB?.trim() || process.env.ADB?.trim();
  if (explicit) return explicit;

  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  const sdkRoots = [
    process.env.ANDROID_HOME?.trim(),
    process.env.ANDROID_SDK_ROOT?.trim(),
    path.join(os.homedir(), "Library", "Android", "sdk"),
    path.join(os.homedir(), "Android", "Sdk"),
  ].filter((v): v is string => Boolean(v));

  for (const sdkRoot of sdkRoots) {
    const candidate = path.join(sdkRoot, "platform-tools", exe);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "adb";
}

export function resolveApk(): string | null {
  const explicit = process.env.TEA_HELPER_APK?.trim();
  if (explicit) {
    const p = path.resolve(explicit);
    return existsSync(p) ? p : null;
  }

  const bases = [process.cwd(), repoRoot()];
  const rels = [
    path.join("apps", "android-helper", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    path.join("apps", "android-helper", "app", "build", "outputs", "apk", "release", "app-release.apk"),
  ];

  for (const base of bases) {
    for (const rel of rels) {
      const candidate = path.join(base, rel);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function apkVersion(apkPath: string): string | null {
  const metaPath = path.join(path.dirname(apkPath), "output-metadata.json");
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
      elements?: Array<{ versionName?: string }>;
    };
    const v = meta.elements?.[0]?.versionName?.trim();
    return v || null;
  } catch {
    return null;
  }
}
