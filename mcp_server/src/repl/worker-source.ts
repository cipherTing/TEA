import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const SIBLING_ENTRY = path.join(MODULE_DIR, "worker-entry.js");

/**
 * Absolute path to the compiled isolated REPL worker entry module spawned via
 * `child_process.spawn(process.execPath, ["--no-warnings=ExperimentalWarning", WORKER_ENTRY_PATH], { env: {}, serialization: "advanced" })`.
 * Falls back to `../../dist/repl/worker-entry.js` when executed directly from `src/` (e.g. Vitest).
 */
export const WORKER_ENTRY_PATH = existsSync(SIBLING_ENTRY)
  ? SIBLING_ENTRY
  : path.resolve(MODULE_DIR, "../../dist/repl/worker-entry.js");
