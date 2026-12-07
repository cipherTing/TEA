export const HOLD_MS = 700;

export function pageHeader(page: string | null | undefined): string {
  return `page: ${page && page.length > 0 ? page : "null"}`;
}
