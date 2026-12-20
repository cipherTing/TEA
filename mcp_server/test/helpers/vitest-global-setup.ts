import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MCP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO_ROOT = path.resolve(MCP_ROOT, "..");

function maxMtimeMs(dir: string): number {
  let latest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, maxMtimeMs(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      latest = Math.max(latest, fs.statSync(full).mtimeMs);
    }
  }
  return latest;
}

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export default function globalSetup(): void {
  const srcDir = path.join(MCP_ROOT, "src");
  const distDir = path.join(MCP_ROOT, "dist");
  const distMain = path.join(distDir, "main.js");
  const workerEntrySrc = path.join(srcDir, "repl", "worker-entry.ts");
  const requiredOutputs = [distMain];
  if (fs.existsSync(workerEntrySrc)) {
    requiredOutputs.push(path.join(distDir, "repl", "worker-entry.js"));
  }

  let newestInputMs = maxMtimeMs(srcDir);
  for (const cfg of [
    path.join(MCP_ROOT, "tsconfig.json"),
    path.join(REPO_ROOT, "tsconfig.base.json"),
  ]) {
    const mtime = statMtimeMs(cfg);
    if (mtime !== null) newestInputMs = Math.max(newestInputMs, mtime);
  }

  const needsBuild = requiredOutputs.some((output) => {
    const outMtime = statMtimeMs(output);
    return outMtime === null || outMtime < newestInputMs;
  });

  if (!needsBuild) return;

  const tscBin = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  fs.rmSync(distDir, { recursive: true, force: true });
  execFileSync(process.execPath, [tscBin, "-p", path.join(MCP_ROOT, "tsconfig.json")], {
    cwd: MCP_ROOT,
    stdio: "inherit",
  });
  fs.chmodSync(distMain, 0o755);
}
