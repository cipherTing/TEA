export function computeAndroidVersionCode(semver: string): number;

export function assertTagMatchesPackageVersion(tag: string, pkgVersion: string): string;

export function rewriteReadmeForNpm(readmeText: string, ref: string): string;

export function stageNpmPackageAssets(opts: {
  repoRoot: string;
  apkPath: string;
  metadataPath: string;
  iosSimulatorZipPath?: string | null | undefined;
  expectedVersion?: string | undefined;
  expectedVersionCode?: number | undefined;
}): {
  stagedApk: string;
  stagedMetadata: string;
  stagedIosSimulatorZip?: string;
};

export function buildReleaseBundle(opts: {
  repoRoot: string;
  version: string;
  apkPath: string;
  iosSimulatorZipPath?: string | null | undefined;
  outDir: string;
}): Promise<{
  apkOut: string;
  iosSimulatorZipOut?: string;
  skillsZipOut: string;
  checksumsOut: string;
}>;
