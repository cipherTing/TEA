import { z } from "zod/v4";

// ---- Platform & Protocol Primitives (Zero Upward Imports) ----

export const TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"] as const;
export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];

export const EXPOSED_PLATFORMS = ["android", "ios-simulator"] as const;
export type ExposedPlatform = (typeof EXPOSED_PLATFORMS)[number];

export type OsFamily = "android" | "ios";

export function isIosPlatform(platform: TargetPlatform | OsFamily | null | undefined): boolean {
  return platform === "ios" || platform === "ios-simulator" || platform === "ios-device";
}

export const PlatformSchema = z.enum(EXPOSED_PLATFORMS);

export const MATCH_MODES = ["exact", "contains", "regex"] as const;
export type MatchMode = (typeof MATCH_MODES)[number];
const MatchModeSchema = z.enum(MATCH_MODES);

const SWIPE_DIRECTIONS = ["up", "down", "left", "right"] as const;
const SwipeDirectionSchema = z.enum(SWIPE_DIRECTIONS);

const PRESS_KEYS = [
  "home",
  "enter",
  "backspace",
  "paste",
  "back",
  "recents",
  "notifications",
] as const;
export type PressKey = (typeof PRESS_KEYS)[number];
export const PressKeySchema = z.enum(PRESS_KEYS);

export const LandingReasonSchema = z.enum(["completed", "blocked"]);

/** Component-bound deterministic 6-char lowercase base36 ref (`@[0-9a-z]{6}`, 7–8 on collision). */
export const ELEMENT_REF_REGEX = /^@[0-9a-z]{6,8}$/;

// ---- Reusable Primitive & Target Schemas ----

const FiniteNumberSchema = z.number().refine(Number.isFinite, {
  message: "Expected a finite number",
});

const CoordTupleSchema = z.tuple([FiniteNumberSchema, FiniteNumberSchema]);

const CoordUnitSchema = z.enum(["px", "percent"]);

const ElementRefSchema = z
  .string()
  .regex(
    ELEMENT_REF_REGEX,
    'Expected component short ref "@<6-8 lowercase base36>" (e.g. "@7k2mpq")',
  );

const RectBoundsSchema = z
  .strictObject({
    left: FiniteNumberSchema,
    top: FiniteNumberSchema,
    right: FiniteNumberSchema,
    bottom: FiniteNumberSchema,
    unit: CoordUnitSchema.optional(),
  })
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
 * Exact presence/refusal checks are still run by `extractVisualDragPoint` so
 * `vision_target_not_found` error semantics remain intact.
 */
const VisionMatchSchema = z.looseObject({
  kind: z.literal("locate"),
});

export const DragTargetSchema = z.union([ElementRefSchema, CoordTupleSchema, VisionMatchSchema]);

// ---- Per-Method Orthogonal Schemas (Single Canonical Shape) ----

export const NoArgsSchema = z.tuple([]);

export const ListAppsOptionsSchema = z.strictObject({
  includeSystemApps: z.boolean().optional(),
  query: z.string().optional(),
});

export const OpenAppArgsSchema = z.tuple([
  z.string().trim().min(1, "appId must be a non-empty string"),
  z.strictObject({ entry: z.string().optional() }).optional(),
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

export const UiTreeOptionsSchema = z.strictObject({
  includeSystemUi: z.boolean().optional(),
  includeInvisible: z.boolean().optional(),
  windows: z
    .array(WindowIdSchema)
    .min(1, "windows must be a non-empty array when provided")
    .optional(),
});

// Only timing crosses IPC. The callback and its result stay in the sandbox.
export const WaitForReadSchema = z.strictObject({
  deadlineMs: z.number().int().positive(),
  nextReadMs: z.number().int().nonnegative().optional(),
});

export const ScreenshotOptionsSchema = z.strictObject({});

const pressOptions = {
  longPress: z.boolean().optional(),
  durationMs: FiniteNumberSchema.min(40).max(10_000).optional(),
};

const RefClickOptionsSchema = z.strictObject({
  ...pressOptions,
  timeoutMs: z.number().int().min(0).max(500).optional(),
  offset: CoordTupleSchema.optional(),
});

const CoordClickOptionsSchema = z
  .strictObject({
    unit: CoordUnitSchema.optional(),
    description: z.string().optional(),
    ...pressOptions,
    expectedWidth: FiniteNumberSchema.positive().optional(),
    expectedHeight: FiniteNumberSchema.positive().optional(),
  })
  .refine((o) => (o.expectedWidth !== undefined) === (o.expectedHeight !== undefined), {
    message: "Provide both expectedWidth and expectedHeight together",
  });

// The calling method sets the discriminator, never the caller's target value.
export const ClickRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("point"),
    point: CoordTupleSchema,
    options: CoordClickOptionsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("node"),
    ref: ElementRefSchema,
    options: RefClickOptionsSchema.optional(),
  }),
]);
export type ClickRequest = z.infer<typeof ClickRequestSchema>;

export const TypeTextArgsSchema = z.tuple([
  z.string(),
  z.strictObject({ append: z.boolean().optional() }).optional(),
]);

export const SetClipboardArgsSchema = z.tuple([
  z.string().min(1, "Clipboard text must not be empty"),
]);

export const PressKeyArgsSchema = z.tuple([
  PressKeySchema,
  z.strictObject({ count: z.number().int().min(1).max(200).optional() }).optional(),
]);

const WithinTargetSchema = z.union([ElementRefSchema, RectBoundsSchema]);

function makeDirectionalGestureSchema(maxDurationMs: number) {
  return z.strictObject({
    direction: SwipeDirectionSchema,
    within: WithinTargetSchema.optional(),
    distance: FiniteNumberSchema.min(10).max(90).optional(),
    durationMs: FiniteNumberSchema.min(50).max(maxDurationMs).optional(),
  });
}

function makeExplicitGestureSchema(maxDurationMs: number) {
  return z.strictObject({
    from: CoordTupleSchema,
    to: CoordTupleSchema,
    unit: CoordUnitSchema.optional(),
    durationMs: FiniteNumberSchema.min(50).max(maxDurationMs).optional(),
  });
}

export const ScrollOptionsSchema = z.union([
  makeDirectionalGestureSchema(2000),
  makeExplicitGestureSchema(2000),
]);

export const SwipeOptionsSchema = z.union([
  makeDirectionalGestureSchema(1000),
  makeExplicitGestureSchema(1000),
]);

export const DragOptionsSchema = z.strictObject({
  unit: CoordUnitSchema.optional(),
  holdStartMs: z.number().int().min(0).max(5_000).optional(),
  durationMs: z.number().int().min(50).max(3_000).optional(),
  holdEndMs: z.number().int().min(0).max(2_000).optional(),
  fromOffset: CoordTupleSchema.optional(),
  toOffset: CoordTupleSchema.optional(),
});

export const WaitTransientOptionsSchema = z.strictObject({
  matchText: z.string().refine((s) => s.trim().length > 0, "matchText must be non-empty"),
  matchMode: MatchModeSchema.optional(),
  timeoutMs: z.number().int().min(100).max(5_000).optional(),
});

// ---- Visual Localization Schemas ----

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MinPresenceProbabilitySchema = FiniteNumberSchema.min(0.01).max(1.0);

const ScreenshotHandleWireSchema = z.looseObject({
  __teaImageId: z.string().trim().min(1, "ScreenshotHandle requires a non-empty __teaImageId"),
  __teaRelPath: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  format: z.string().optional(),
  savedPath: z.string().optional(),
});

const FastFindByImagePositionalOptionsSchema = z.strictObject({
  minPresenceProbability: MinPresenceProbabilitySchema.optional(),
});

const FastFindByImageTargetEntrySchema = z.union([
  z.string().trim().min(1, "target description must be a non-empty string"),
  z.strictObject({
    target: z.string().trim().min(1, "target description must be a non-empty string"),
    minPresenceProbability: MinPresenceProbabilitySchema.optional(),
  }),
]);

const FastFindByImageTargetsMapSchema = z
  .record(z.string().trim().min(1), FastFindByImageTargetEntrySchema)
  .refine((targets) => Object.keys(targets).length >= 1 && Object.keys(targets).length <= 8, {
    message: "targets must contain between 1 and 8 entries",
  })
  .refine((targets) => Object.keys(targets).every((k) => !UNSAFE_OBJECT_KEYS.has(k)), {
    message: "targets must not use reserved prototype property names",
  });

const FastFindByImageSingleObjectSchema = z.strictObject({
  shot: ScreenshotHandleWireSchema,
  target: z.string().trim().min(1, "target must be a non-empty English description"),
  minPresenceProbability: MinPresenceProbabilitySchema.optional(),
});

const FastFindByImageBatchObjectSchema = z.strictObject({
  shot: ScreenshotHandleWireSchema,
  targets: FastFindByImageTargetsMapSchema,
  minPresenceProbability: MinPresenceProbabilitySchema.optional(),
});

export const FastFindByImageObjectSchema = z.union([
  FastFindByImageSingleObjectSchema,
  FastFindByImageBatchObjectSchema,
]);

export const FastFindByImagePositionalArgsSchema = z.union([
  z.tuple([
    ScreenshotHandleWireSchema,
    z.string().trim().min(1, "target must be a non-empty English description"),
  ]),
  z.tuple([
    ScreenshotHandleWireSchema,
    z.string().trim().min(1, "target must be a non-empty English description"),
    FastFindByImagePositionalOptionsSchema.optional(),
  ]),
]);

export const FastFindByImageArgsSchema = z.union([
  FastFindByImagePositionalArgsSchema,
  z.tuple([FastFindByImageObjectSchema]),
]);
