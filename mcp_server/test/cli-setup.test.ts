import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseSetupArgs, runSetupCli } from "../src/cli-setup.js";
import { helperSetupRequiredError } from "../src/device/types.js";

const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const engine = vi.hoisted(() => ({ loaded: vi.fn(), run: vi.fn() }));
vi.mock("../src/device/setup.js", () => {
  engine.loaded();
  return { runHelperSetup: engine.run };
});

describe("tea-mcp setup", () => {
  it("accepts aliases, normalizes the platform and preserves literal values", () => {
    expect(
      parseSetupArgs(["-p", " Android ", "-d", "emulator-5554", "-f", "--apk", "a b.apk"]),
    ).toEqual({
      platform: "android",
      device: "emulator-5554",
      force: true,
      fromRelease: false,
      apkPath: "a b.apk",
      helperDir: null,
    });
    expect(
      parseSetupArgs([
        "--platform=ios-simulator",
        "--device=O'Brien 1",
        "--from-release",
        "--helper-dir=/tmp/a=b c",
        "--force",
      ]),
    ).toEqual({
      platform: "ios-simulator",
      device: "O'Brien 1",
      force: true,
      fromRelease: true,
      apkPath: null,
      helperDir: "/tmp/a=b c",
    });
    expect(parseSetupArgs(["--platform", "android", "--apk=a=b.apk"])).toEqual({
      platform: "android",
      device: null,
      force: false,
      fromRelease: false,
      apkPath: "a=b.apk",
      helperDir: null,
    });
    expect(parseSetupArgs(["-h"])).toBeNull();
  });

  it("rejects missing, unknown and unsupported arguments without loading the engine", () => {
    for (const args of [[], ["--platform=ios-device"], ["--platform=ios"], ["-p", "bad"]]) {
      expect(() => parseSetupArgs(args)).toThrow(
        "--platform must be one of: android, ios-simulator",
      );
    }
    for (const flag of ["-p", "-d", "--platform", "--device", "--apk", "--helper-dir"]) {
      for (const tail of [[], ["  "], ["--force"]]) {
        expect(() => parseSetupArgs([flag, ...tail])).toThrow(`Missing value for ${flag}`);
      }
    }
    for (const arg of [
      "--device=",
      "--apk=",
      "--helper-dir=",
      "--force=false",
      "--from-release=0",
      "--help=1",
      "--mcp-dist=/tmp",
      "--unknown",
      "extra",
    ]) {
      expect(() => parseSetupArgs(["-p", "android", arg])).toThrow();
    }
  });

  it("defers setup until validation succeeds and forwards parsed options exactly once", async () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runSetupCli(["--help"]);
      expect(output).toHaveBeenCalledWith(expect.stringContaining("Usage: tea-mcp setup"));
    } finally {
      output.mockRestore();
    }
    await expect(runSetupCli(["--platform=bad"])).rejects.toThrow("--platform");
    expect(engine.loaded).not.toHaveBeenCalled();
    const args = ["--platform=android", "-f", "--device=SER-1", "--apk=build/test 1.apk"];
    await runSetupCli(args);
    expect(engine.loaded).toHaveBeenCalledTimes(1);
    expect(engine.run).toHaveBeenCalledTimes(1);
    expect(engine.run).toHaveBeenCalledWith(parseSetupArgs(args));
  });

  it("compiled help and errors exit without serving MCP input", () => {
    const input = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "setup-test", version: "1" },
      },
    })}\n`;
    const invoke = (arg: string) =>
      spawnSync(process.execPath, [main, "setup", arg], { encoding: "utf8", input, timeout: 5000 });
    for (const flag of ["-h", "--help"]) {
      const res = invoke(flag);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toMatch(/^Usage: tea-mcp setup --platform/);
      expect(res.stdout).toContain("android | ios-simulator");
      for (const opt of [
        "-p, --platform",
        "-d, --device",
        "-f, --force",
        "--from-release",
        "--helper-dir",
        "--apk",
        "-h, --help",
      ]) {
        expect(res.stdout).toContain(opt);
      }
      expect(res.stdout).not.toMatch(/jsonrpc|ios-device|--ipa|--profile|--mcp-dist/);
    }
    const bad = invoke("--platform=ios-device");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("--platform must be one of: android, ios-simulator");
  }, 20_000);
});

function setupMessage(entry: string | undefined, device?: string, platform = process.platform) {
  const argv = entry === undefined ? [process.execPath] : [process.execPath, entry];
  vi.stubGlobal(
    "process",
    Object.create(process, { argv: { value: argv }, platform: { value: platform } }),
  );
  try {
    return helperSetupRequiredError("android", "Upgrade.", device).message;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("helper_setup_required", () => {
  it("pins the package version only for a missing or non-file entry", () => {
    for (const entry of [undefined, path.dirname(main), `${main}.missing`]) {
      expect(setupMessage(entry, "  ")).toContain(
        `\`npx -y tea-mcp@${pkg.version} setup --platform android\``,
      );
    }
    expect(setupMessage(main, "A-1")).toContain("node ");
    expect(setupMessage(main, "A-1")).toContain("setup --platform android --device A-1");
    expect(setupMessage(main)).not.toContain("npx");
    expect(helperSetupRequiredError("ios-device", "Upgrade.").message).not.toContain(
      "setup --platform",
    );
  });

  it.skipIf(process.platform === "win32")(
    "resolves symlinks and round-trips POSIX path and device quoting",
    () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tea O'Brien $test "));
      try {
        const file = path.join(dir, "fake entry.cjs");
        writeFileSync(file, "console.log(JSON.stringify(process.argv.slice(1)))");
        const link = path.join(dir, "tea-mcp");
        symlinkSync(file, link);
        const device = `A 'quoted' "id" $HOME; (test)`;
        const message = setupMessage(link, device);
        const command = message.match(/Setup command: `(.*)`$/)?.[1];
        expect(command).toMatch(/^node /);
        const run = spawnSync("/bin/sh", ["-c", command!], { encoding: "utf8", timeout: 5000 });
        expect(run.status, run.stderr).toBe(0);
        expect(JSON.parse(run.stdout)).toEqual([
          realpathSync(file),
          "setup",
          "--platform",
          "android",
          "--device",
          device,
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("identifies PowerShell and doubles embedded apostrophes inside literal arguments", () => {
    const message = setupMessage(main, "O'Brien $HOME & 1", "win32");
    expect(message).toContain("Setup command (PowerShell):");
    expect(message).toContain("--device 'O''Brien $HOME & 1'");
  });
});
