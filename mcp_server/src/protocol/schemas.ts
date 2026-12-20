import { z } from "zod/v4";
import { MATCH_MODES, PressKeySchema, SwipeDirectionSchema } from "../params.js";
import {
  MapInspectOptionsSchema,
  MapOverviewOptionsSchema,
  MapRouteOptionsSchema,
} from "../map/params.js";

/** Component-bound deterministic 6-char lowercase base36 ref (`@[0-9a-z]{6}`, 7–8 on collision). */
export const ELEMENT_REF_REGEX = /^@[0-9a-z]{6,8}$/;

/** Single source of truth for all common `tea.*` RPC methods (both Android & iOS). */
export const TEA_METHOD_NAMES = [
  "getCapabilities",
  "listApps",
  "openApp",
  "closeApp",
  "openUrl",
  "uiTree",
  "screenshot",
  "click",
  "typeText",
  "setClipboard",
  "scroll",
  "swipe",
  "drag",
  "pressKey",
  "fastFindByImage",
  "waitTransient",
  "sleep",
  "map.overview",
  "map.inspect",
  "map.route",
] as const;

/** iOS-only RPC methods exposed on `tea` when running on iOS platforms. */
export const TEA_IOS_ONLY_METHODS = ["isAccessibilityReady"] as const;

/** All RPC method names registered in the REPL worker namespace. */
export const TEA_ALL_METHOD_NAMES = [
  ...TEA_METHOD_NAMES.filter((m) => !m.startsWith("map.")),
  ...TEA_IOS_ONLY_METHODS,
  ...TEA_METHOD_NAMES.filter((m) => m.startsWith("map.")),
] as const;

export const TEA_WORKER_TOP_METHODS = [
  "getCapabilities",
  "listApps",
  "openApp",
  "closeApp",
  "openUrl",
  "isAccessibilityReady",
  "uiTree",
  "screenshot",
  "click",
  "typeText",
  "setClipboard",
  "scroll",
  "swipe",
  "drag",
  "pressKey",
  "fastFindByImage",
  "waitTransient",
  "sleep",
] as const;

export const TEA_WORKER_MAP_METHODS = ["overview", "inspect", "route"] as const;

// ---- Reusable Primitive & Target Schemas ----

export const FiniteNumberSchema = z.number().refine(Number.isFinite, {
  message: "Expected a finite number",
});

export const CoordTupleSchema = z.tuple([FiniteNumberSchema, FiniteNumberSchema]);

export const PixelOffsetSchema = z.tuple([FiniteNumberSchema, FiniteNumberSchema]);

export const CoordUnitSchema = z.enum(["px", "percent"]);

export const ElementRefSchema = z.string().regex(
  ELEMENT_REF_REGEX,
  'Expected component short ref "@<6-8 lowercase base36>" (e.g. "@7k2mpq")',
);

export const MatchModeSchema = z.enum(MATCH_MODES);

export const SelectorSchema = z
  .object({
    matchText: z.string().optional(),
    matchLabel: z.string().optional(),
    matchType: z.string().optional(),
    matchId: z.string().optional(),
    anchorText: z.string().optional(),
    matchIndex: z.number().int().min(0).optional(),
    matchMode: MatchModeSchema.optional(),
  })
  .strict()
  .refine(
    (s) =>
      s.matchText !== undefined ||
      s.matchLabel !== undefined ||
      s.matchType !== undefined ||
      s.matchId !== undefined,
    { message: "Provide at least one matchText, matchLabel, matchType, or matchId field" },
  );

export const RectBoundsSchema = z
  .object({
    left: FiniteNumberSchema,
    top: FiniteNumberSchema,
    right: FiniteNumberSchema,
    bottom: FiniteNumberSchema,
    unit: CoordUnitSchema.optional(),
  })
  .strict()
  .refine((r) => r.left < r.right && r.top < r.bottom, {
    message: "Rect bounds must satisfy left < right and top < bottom",
  })
  .refine(
    (r) =>
      r.unit === "percent"
        ? r.left >= 0 && r.top >= 0 && r.right <= 100 && r.bottom <= 100
        : r.left >= 0 && r.top >= 0 && r.right >= 0 && r.bottom >= 0,
    { message: "Rect bounds out of valid range (0..100 for percent, >= 0 for px)" },
  );

/**
 * Vision locate output object returned by `tea.fastFindByImage(...)`.
 * Exact presence/refusal checks are still run by `extractLocateClickTarget` so
 * `vision_target_not_found` error semantics remain intact.
 */
export const VisionMatchSchema = z
  .object({
    kind: z.literal("locate"),
  })
  .passthrough();

export const ActionTargetSchema = z.union([
  ElementRefSchema,
  CoordTupleSchema,
  VisionMatchSchema,
  SelectorSchema,
]);

// ---- Per-Method Orthogonal Schemas (Single Canonical Shape) ----

export const NoArgsSchema = z.tuple([]);

export const ListAppsOptionsSchema = z
  .object({
    includeSystemApps: z.boolean().optional(),
    query: z.string().optional(),
  })
  .strict();

export const OpenAppArgsSchema = z.tuple([
  z.string().trim().min(1, "appId must be a non-empty string"),
  z.object({ entry: z.string().optional() }).strict().optional(),
]);

export const CloseAppArgsSchema = z.tuple([
  z.string().trim().min(1, "appId must be a non-empty string"),
]);

export const OpenUrlArgsSchema = z.tuple([
  z.string().trim().min(1, "url must be a non-empty string"),
]);

export const IsAccessibilityReadyArgsSchema = z.tuple([
  z
    .string()
    .trim()
    .min(1, "appId must be a non-empty string")
    .refine((s) => !/\s/.test(s), "appId must not contain whitespace")
    .optional(),
]);

export const SleepArgsSchema = z.tuple([
  z
    .number()
    .int("sleep ms must be an integer")
    .min(0, "sleep ms must be >= 0")
    .max(60_000, "sleep ms must be <= 60000"),
]);

const WindowIdSchema = z
  .string()
  .trim()
  .min(1, "window ID must be non-empty")
  .refine((s) => !/[\s,]/.test(s), "window ID must not contain whitespace or commas");

export const UiTreeOptionsSchema = z
  .object({
    includeSystemUi: z.boolean().optional(),
    includeInvisible: z.boolean().optional(),
    windows: z.array(WindowIdSchema).min(1, "windows must be a non-empty array when provided").optional(),
  })
  .strict();

export const ScreenshotOptionsSchema = z.object({}).strict();

export const RefClickOptionsSchema = z
  .object({
    longPress: z.boolean().optional(),
    durationMs: FiniteNumberSchema.min(40).max(10_000).optional(),
    timeoutMs: z.number().int().min(0).max(500).optional(),
    offset: PixelOffsetSchema.optional(),
  })
  .strict();

export const SelectorClickOptionsSchema = z
  .object({
    includeSystemUi: z.boolean().optional(),
    longPress: z.boolean().optional(),
    durationMs: FiniteNumberSchema.min(40).max(10_000).optional(),
    timeoutMs: z.number().int().min(0).max(500).optional(),
    offset: PixelOffsetSchema.optional(),
  })
  .strict();

export const CoordClickOptionsSchema = z
  .object({
    unit: CoordUnitSchema.optional(),
    description: z.string().optional(),
    longPress: z.boolean().optional(),
    durationMs: FiniteNumberSchema.min(40).max(10_000).optional(),
    expectedWidth: FiniteNumberSchema.positive().optional(),
    expectedHeight: FiniteNumberSchema.positive().optional(),
  })
  .strict()
  .refine((o) => (o.expectedWidth !== undefined) === (o.expectedHeight !== undefined), {
    message: "Provide both expectedWidth and expectedHeight together",
  });

export const TypeTextArgsSchema = z.tuple([
  z.string(),
  z.object({ append: z.boolean().optional() }).strict().optional(),
]);

export const SetClipboardArgsSchema = z.tuple([
  z.string().min(1, "Clipboard text must not be empty"),
]);

export const PressKeyArgsSchema = z.tuple([
  PressKeySchema,
  z.object({ count: z.number().int().min(1).max(200).optional() }).strict().optional(),
]);

export const WithinTargetSchema = z.union([
  ElementRefSchema,
  RectBoundsSchema,
  SelectorSchema,
]);

export function makeDirectionalGestureSchema(maxDurationMs: number) {
  return z
    .object({
      direction: SwipeDirectionSchema,
      within: WithinTargetSchema.optional(),
      distance: FiniteNumberSchema.min(10).max(90).optional(),
      durationMs: FiniteNumberSchema.min(50).max(maxDurationMs).optional(),
      includeSystemUi: z.boolean().optional(),
    })
    .strict();
}

export function makeExplicitGestureSchema(maxDurationMs: number) {
  return z
    .object({
      from: CoordTupleSchema,
      to: CoordTupleSchema,
      unit: CoordUnitSchema.optional(),
      durationMs: FiniteNumberSchema.min(50).max(maxDurationMs).optional(),
    })
    .strict();
}

export const ScrollOptionsSchema = z.union([
  makeDirectionalGestureSchema(2000),
  makeExplicitGestureSchema(2000),
]);

export const SwipeOptionsSchema = z.union([
  makeDirectionalGestureSchema(1000),
  makeExplicitGestureSchema(1000),
]);

export const DragOptionsSchema = z
  .object({
    unit: CoordUnitSchema.optional(),
    holdStartMs: z.number().int().min(0).max(5_000).optional(),
    durationMs: z.number().int().min(50).max(3_000).optional(),
    holdEndMs: z.number().int().min(0).max(2_000).optional(),
    includeSystemUi: z.boolean().optional(),
    fromOffset: PixelOffsetSchema.optional(),
    toOffset: PixelOffsetSchema.optional(),
  })
  .strict();

export const WaitTransientOptionsSchema = z
  .object({
    matchText: z.string().refine((s) => s.trim().length > 0, "matchText must be non-empty"),
    matchMode: MatchModeSchema.optional(),
    timeoutMs: z.number().int().min(100).max(5_000).optional(),
  })
  .strict();

export const FastFindByImagePlaceholderSchema = z.any();

/**
 * Registry mapping every `tea.*` RPC method to its primary Zod v4 schema so
 * CI contract gates can cross-verify complete protocol coverage.
 */
export const TEA_RPC_SCHEMAS = {
  getCapabilities: NoArgsSchema,
  listApps: ListAppsOptionsSchema,
  openApp: OpenAppArgsSchema,
  closeApp: CloseAppArgsSchema,
  openUrl: OpenUrlArgsSchema,
  isAccessibilityReady: IsAccessibilityReadyArgsSchema,
  uiTree: UiTreeOptionsSchema,
  screenshot: ScreenshotOptionsSchema,
  click: ActionTargetSchema,
  typeText: TypeTextArgsSchema,
  setClipboard: SetClipboardArgsSchema,
  scroll: ScrollOptionsSchema,
  swipe: SwipeOptionsSchema,
  drag: DragOptionsSchema,
  pressKey: PressKeyArgsSchema,
  fastFindByImage: FastFindByImagePlaceholderSchema,
  waitTransient: WaitTransientOptionsSchema,
  sleep: SleepArgsSchema,
  "map.overview": MapOverviewOptionsSchema,
  "map.inspect": MapInspectOptionsSchema,
  "map.route": MapRouteOptionsSchema,
} as const satisfies Record<(typeof TEA_ALL_METHOD_NAMES)[number], z.ZodType>;
