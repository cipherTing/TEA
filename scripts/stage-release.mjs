#!/usr/bin/env node
// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertTagMatchesPackageVersion,
  buildReleaseBundle,
  computeAndroidVersionCode,
  stageNpmPackageAssets,
} from "./release-utils.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BOOLEAN_FLAGS = new Set(["print-version-code"]);
const VALUE_FLAGS = new Set(["tag", "version", "apk", "metadata", "ios-simulator-zip", "out-dir"]);

/**
 * @param {string[]} argv
 * @returns {{
 *   printVersionCode?: boolean;
 *   tag?: string;
 *   version?: string;
 *   apk?: string;
 *   metadata?: string;
 *   "ios-simulator-zip"?: string;
 *   "out-dir"?: string;
 * }}
 */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      args.printVersionCode = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      const allowed = [
        ...Array.from(BOOLEAN_FLAGS, (f) => `--${f}`),
        ...Array.from(VALUE_FLAGS, (f) => `--${f}`),
      ].join(", ");
      throw new Error(`Unknown flag: ${token}. Allowed flags: ${allowed}`);
    }
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for flag --${key}`);
    }
    args[key] = val;
    i += 1;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(readFileSync(path.join(repoRoot, "mcp_server", "package.json"), "utf8"));
const pkgVersion = String(pkg.version ?? "").trim();

const version = args.tag
  ? assertTagMatchesPackageVersion(args.tag, pkgVersion)
  : (args.version ?? pkgVersion);

if (args.version && args.version !== pkgVersion) {
  throw new Error(
    `--version "${args.version}" does not match mcp_server/package.json version "${pkgVersion}".`,
  );
}

const versionCode = computeAndroidVersionCode(version);

if (args.printVersionCode) {
  process.stdout.write(`${versionCode}\n`);
  process.exit(0);
}

if (!args.apk || !args.metadata) {
  throw new Error("Staging mode requires both --apk <path> and --metadata <path>.");
}

const apkPath = path.resolve(args.apk);
const metadataPath = path.resolve(args.metadata);
const iosSimulatorZipPath = args["ios-simulator-zip"]
  ? path.resolve(args["ios-simulator-zip"])
  : undefined;

const staged = stageNpmPackageAssets({
  repoRoot,
  apkPath,
  metadataPath,
  ...(iosSimulatorZipPath ? { iosSimulatorZipPath } : {}),
  expectedVersion: version,
  expectedVersionCode: versionCode,
});
process.stdout.write(
  `Staged npm package assets: ${staged.stagedApk}${staged.stagedIosSimulatorZip ? `, ${staged.stagedIosSimulatorZip}` : ""}\n`,
);

if (args["out-dir"]) {
  const outDir = path.resolve(args["out-dir"]);
  const bundle = await buildReleaseBundle({
    repoRoot,
    version,
    apkPath,
    ...(iosSimulatorZipPath ? { iosSimulatorZipPath } : {}),
    outDir,
  });
  const builtPaths = [
    bundle.apkOut,
    ...(bundle.iosSimulatorZipOut ? [bundle.iosSimulatorZipOut] : []),
    bundle.skillsZipOut,
    bundle.checksumsOut,
  ];
  process.stdout.write(`Built release assets:\n${builtPaths.map((p) => `  ${p}`).join("\n")}\n`);
}
