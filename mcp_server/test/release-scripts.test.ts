import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertTagMatchesPackageVersion,
  buildReleaseBundle,
  computeAndroidVersionCode,
  stageNpmPackageAssets,
} from "../../scripts/release-utils.mjs";

describe("release-utils.mjs release invariants", () => {
  it("computeAndroidVersionCode maps semver deterministically and rejects prereleases or overflows", () => {
    expect(computeAndroidVersionCode("0.1.0")).toBe(100);
    expect(computeAndroidVersionCode("0.1.1")).toBe(101);
    expect(computeAndroidVersionCode("0.2.0")).toBe(200);
    expect(computeAndroidVersionCode("1.0.0")).toBe(10000);
    expect(computeAndroidVersionCode("2.15.9")).toBe(21509);

    expect(() => computeAndroidVersionCode("0.0.0")).toThrow(/positive|0\.0\.0/i);
    expect(() => computeAndroidVersionCode("0.100.0")).toThrow(/range|overflow|99/i);
    expect(() => computeAndroidVersionCode("0.1.100")).toThrow(/range|overflow|99/i);
    expect(() => computeAndroidVersionCode("0.1.0-beta.1")).toThrow(/semver/i);
    expect(() => computeAndroidVersionCode("v0.1.0")).toThrow(/semver/i);
  });

  it("assertTagMatchesPackageVersion enforces exact v<version> match", () => {
    expect(assertTagMatchesPackageVersion("v0.1.0", "0.1.0")).toBe("0.1.0");
    expect(() => assertTagMatchesPackageVersion("v0.1.1", "0.1.0")).toThrow(/mismatch/i);
    expect(() => assertTagMatchesPackageVersion("0.1.0", "0.1.0")).toThrow(/v0\.1\.0/);
  });

  it("buildReleaseBundle packages clean tea-skills zip excluding __pycache__/.DS_Store and writes SHA256SUMS.txt", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-release-bundle-"));
    try {
      const repoDir = path.join(tmp, "repo");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(path.join(repoDir, "skills", "tea", "references"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "skills", "tea-archive", "scripts", "__pycache__"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(repoDir, "skills", "tea", "SKILL.md"), "# tea\n");
      fs.writeFileSync(path.join(repoDir, "skills", "tea", ".DS_Store"), "junk");
      fs.writeFileSync(path.join(repoDir, "skills", "tea-archive", "SKILL.md"), "# archive\n");
      fs.writeFileSync(
        path.join(repoDir, "skills", "tea-archive", "scripts", "check_notes.py"),
        "print('ok')\n",
      );
      fs.writeFileSync(
        path.join(repoDir, "skills", "tea-archive", "scripts", "__pycache__", "check_notes.cpython-312.pyc"),
        "bytecode",
      );
      fs.writeFileSync(
        path.join(repoDir, "skills", "tea-archive", "scripts", "stale.pyc"),
        "bytecode",
      );

      const apkPath = path.join(tmp, "app-release.apk");
      fs.writeFileSync(apkPath, "fake-signed-apk-bytes");

      const { apkOut, skillsZipOut, checksumsOut } = buildReleaseBundle({
        repoRoot: repoDir,
        version: "0.1.0",
        apkPath,
        outDir,
      });

      expect(path.basename(apkOut)).toBe("tea-android-helper-v0.1.0.apk");
      expect(path.basename(skillsZipOut)).toBe("tea-skills-v0.1.0.zip");
      expect(path.basename(checksumsOut)).toBe("SHA256SUMS.txt");

      const zipEntries = execFileSync(
        "python3",
        ["-c", "import sys, zipfile; print('\\n'.join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))", skillsZipOut],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n");

      expect(zipEntries).toContain("tea/SKILL.md");
      expect(zipEntries).toContain("tea-archive/SKILL.md");
      expect(zipEntries).toContain("tea-archive/scripts/check_notes.py");
      expect(zipEntries.some((e) => e.includes("__pycache__") || e.endsWith(".pyc") || e.includes(".DS_Store"))).toBe(
        false,
      );

      const apkSha = createHash("sha256").update(fs.readFileSync(apkOut)).digest("hex");
      const zipSha = createHash("sha256").update(fs.readFileSync(skillsZipOut)).digest("hex");
      const checksums = fs.readFileSync(checksumsOut, "utf8");
      expect(checksums).toContain(`${apkSha}  tea-android-helper-v0.1.0.apk`);
      expect(checksums).toContain(`${zipSha}  tea-skills-v0.1.0.zip`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stageNpmPackageAssets stages APK, output-metadata.json, README.md, and LICENSE and rejects missing metadata", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-stage-npm-"));
    try {
      const repoDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(repoDir, "mcp_server"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "README.md"),
        [
          '<source srcset="docs/assets/banner-en-dark.svg" />',
          '<img src="docs/assets/banner-en-light.svg" />',
          '<a href="docs/zh-CN/README.md">简体中文</a>',
          '<a href="#quick-start">Quick Start</a>',
          '<a href="LICENSE">Apache</a>',
          "[`skills/tea`](skills/tea/SKILL.md)",
          "[GitHub](https://github.com/cipherTing/TEA/releases)",
          "[Apache License 2.0](LICENSE)",
        ].join("\n") + "\n",
      );
      fs.writeFileSync(path.join(repoDir, "LICENSE"), "Apache-2.0\n");

      const apkPath = path.join(tmp, "app-release.apk");
      const metadataPath = path.join(tmp, "output-metadata.json");
      fs.writeFileSync(apkPath, "apk-data");
      fs.writeFileSync(
        metadataPath,
        JSON.stringify({ elements: [{ versionCode: 100, versionName: "0.1.0" }] }),
      );

      const res = stageNpmPackageAssets({
        repoRoot: repoDir,
        apkPath,
        metadataPath,
        expectedVersion: "0.1.0",
        expectedVersionCode: 100,
      });
      expect(fs.existsSync(res.stagedApk)).toBe(true);
      expect(fs.existsSync(res.stagedMetadata)).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, "mcp_server", "LICENSE"), "utf8")).toBe("Apache-2.0\n");

      // Staged npm README rewrites repo-relative assets/links to raw/blob GitHub URLs without mutating root README
      const stagedReadme = fs.readFileSync(path.join(repoDir, "mcp_server", "README.md"), "utf8");
      expect(stagedReadme).toContain(
        'srcset="https://raw.githubusercontent.com/cipherTing/TEA/v0.1.0/docs/assets/banner-en-dark.svg"',
      );
      expect(stagedReadme).toContain(
        'src="https://raw.githubusercontent.com/cipherTing/TEA/v0.1.0/docs/assets/banner-en-light.svg"',
      );
      expect(stagedReadme).toContain(
        'href="https://github.com/cipherTing/TEA/blob/v0.1.0/docs/zh-CN/README.md"',
      );
      expect(stagedReadme).toContain('href="#quick-start"');
      expect(stagedReadme).toContain('href="https://github.com/cipherTing/TEA/blob/v0.1.0/LICENSE"');
      expect(stagedReadme).toContain(
        "[`skills/tea`](https://github.com/cipherTing/TEA/blob/v0.1.0/skills/tea/SKILL.md)",
      );
      expect(stagedReadme).toContain("[GitHub](https://github.com/cipherTing/TEA/releases)");
      expect(stagedReadme).toContain(
        "[Apache License 2.0](https://github.com/cipherTing/TEA/blob/v0.1.0/LICENSE)",
      );
      expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toContain(
        'src="docs/assets/banner-en-light.svg"',
      );

      // Rejects APK metadata version mismatch against target release version/versionCode
      expect(() =>
        stageNpmPackageAssets({
          repoRoot: repoDir,
          apkPath,
          metadataPath,
          expectedVersion: "0.2.0",
          expectedVersionCode: 200,
        }),
      ).toThrow(/mismatch|versionCode|versionName/i);

      const wrongCodeMeta = path.join(tmp, "wrong-code.json");
      fs.writeFileSync(
        wrongCodeMeta,
        JSON.stringify({ elements: [{ versionCode: 1, versionName: "0.1.0" }] }),
      );
      expect(() =>
        stageNpmPackageAssets({
          repoRoot: repoDir,
          apkPath,
          metadataPath: wrongCodeMeta,
          expectedVersion: "0.1.0",
          expectedVersionCode: 100,
        }),
      ).toThrow(/versionCode/i);

      // Rejects missing metadata
      expect(() =>
        stageNpmPackageAssets({
          repoRoot: repoDir,
          apkPath,
          metadataPath: path.join(tmp, "missing.json"),
        }),
      ).toThrow(/metadata/i);

      // Rejects malformed metadata lacking versionCode/versionName
      const badMeta = path.join(tmp, "bad-metadata.json");
      fs.writeFileSync(badMeta, JSON.stringify({ elements: [{}] }));
      expect(() =>
        stageNpmPackageAssets({ repoRoot: repoDir, apkPath, metadataPath: badMeta }),
      ).toThrow(/versionCode|versionName/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
