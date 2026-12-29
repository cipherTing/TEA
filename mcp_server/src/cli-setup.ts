import type { HelperSetupOptions } from "./device/setup.js";
import { EXPOSED_PLATFORMS, PlatformSchema } from "./protocol/schemas.js";

const usage = `Usage: tea-mcp setup --platform <${EXPOSED_PLATFORMS.join("|")}> [options]

Prepare the TEA helper when preflight reports helper_setup_required or an upgrade is needed.

  -p, --platform <name>  Target platform: ${EXPOSED_PLATFORMS.join(" | ")} (required)
  -d, --device <id>      Android serial or iOS Simulator UDID
  -f, --force            Force reinstall (Android may uninstall on signature or downgrade conflicts)
  --apk <path>           Android APK path (overrides TEA_HELPER_APK)
  --from-release         Use the prebuilt iOS Simulator bundle from GitHub Releases
  --helper-dir <dir>     iOS helper source directory (overrides TEA_IOS_HELPER_DIR)
  -h, --help             Show this help
`;

export function parseSetupArgs(args: readonly string[]): HelperSetupOptions | null {
  let platform: string | undefined;
  let device: string | null = null;
  let apkPath: string | null = null;
  let helperDir: string | null = null;
  let force = false;
  let fromRelease = false;

  const tokens = args[Symbol.iterator]();
  for (const token of tokens) {
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq < 0 ? token : token.slice(0, eq);
    const value = (): string => {
      const raw = eq < 0 ? tokens.next().value : token.slice(eq + 1);
      if (!raw?.trim() || raw.startsWith("-")) {
        throw new Error(`Missing value for ${flag}. Run with --help for usage.`);
      }
      return raw;
    };
    switch (flag) {
      case "-p":
      case "--platform":
        platform = value().trim().toLowerCase();
        break;
      case "-d":
      case "--device":
        device = value();
        break;
      case "--apk":
        apkPath = value();
        break;
      case "--helper-dir":
        helperDir = value();
        break;
      case "-h":
      case "--help":
      case "-f":
      case "--force":
      case "--from-release":
        if (eq >= 0) throw new Error(`${flag} does not accept a value.`);
        if (flag === "-h" || flag === "--help") return null;
        if (flag === "--from-release") fromRelease = true;
        else force = true;
        break;
      default:
        throw new Error(`Unknown option: ${flag}. Run with --help for usage.`);
    }
  }

  const parsed = PlatformSchema.safeParse(platform);
  if (!parsed.success) {
    throw new Error(
      `--platform must be one of: ${EXPOSED_PLATFORMS.join(", ")}. Run with --help for usage.`,
    );
  }
  return { platform: parsed.data, device, force, fromRelease, apkPath, helperDir };
}

export async function runSetupCli(args: readonly string[]): Promise<void> {
  const options = parseSetupArgs(args);
  if (!options) {
    process.stdout.write(usage);
    return;
  }
  const { runHelperSetup } = await import("./device/setup.js");
  await runHelperSetup(options);
}
