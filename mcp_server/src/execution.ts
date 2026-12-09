import type { TargetPlatform } from "./device/types.js";

export const HOLD_MS = 700;

export function pageHeader(page: string | null | undefined): string {
  return `page: ${page && page.length > 0 ? page : "null"}`;
}

export function foregroundHeader(
  platform: TargetPlatform,
  value: string | null | undefined,
): string {
  const label = platform === "ios" ? "app" : "page";
  return `${label}: ${value && value.length > 0 ? value : "null"}`;
}
