import { HOLD_MS, isIosPlatform } from "../device/types.js";
import { TeaError } from "../errors.js";
import { describeCriteria, PressKeySchema, wireCriteria } from "../params.js";
import {
  ActionTargetSchema,
  CoordClickOptionsSchema,
  CoordTupleSchema,
  ElementRefSchema,
  formatZodError,
  PressKeyArgsSchema,
  parseOrThrow,
  RefClickOptionsSchema,
  SelectorClickOptionsSchema,
  SelectorSchema,
  SetClipboardArgsSchema,
  TypeTextArgsSchema,
} from "../protocol/index.js";
import type { Session } from "../session.js";
import { extractLocateClickTarget } from "../vision.js";
import type { TraceCallContext } from "./scope.js";
import { assertCoordRange, type KernelContext, sanitizeTraceValue } from "./types.js";

function parseArgOrThrow<T>(
  ctx: KernelContext,
  schema: {
    safeParse: (
      v: unknown,
    ) => { success: true; data: T } | { success: false; error: import("zod/v4").ZodError };
  },
  raw: unknown,
  opName: string,
): T {
  try {
    return parseOrThrow(schema as import("zod/v4").ZodType<T>, raw, opName);
  } catch (err) {
    if (err instanceof TeaError) {
      throw ctx.kernelError(err, opName);
    }
    throw err;
  }
}

function throwIfCancelled(signal: AbortSignal | undefined, session: Session): void {
  if (signal?.aborted || session.closed) {
    throw TeaError.cancelled("Operation cancelled because the run or session ended.");
  }
}

async function dispatchCoordinateClick(
  ctx: KernelContext,
  session: Session,
  x: number,
  y: number,
  rawOpts: unknown,
  visionDefaults?: {
    description?: string;
    expectedWidth?: number;
    expectedHeight?: number;
  },
  traceCtx?: TraceCallContext,
) {
  const opts = parseArgOrThrow(ctx, CoordClickOptionsSchema, rawOpts ?? {}, "click");
  const unit = opts.unit;
  assertCoordRange(ctx, [x, y], unit, "click");

  const longPress = opts.longPress ?? false;
  const resolvedDurationMs =
    opts.durationMs !== undefined ? Math.round(opts.durationMs) : longPress ? HOLD_MS : undefined;

  let expectedWidth =
    opts.expectedWidth !== undefined
      ? Math.round(opts.expectedWidth)
      : visionDefaults?.expectedWidth !== undefined
        ? Math.round(visionDefaults.expectedWidth)
        : session.geometry?.width;
  let expectedHeight =
    opts.expectedHeight !== undefined
      ? Math.round(opts.expectedHeight)
      : visionDefaults?.expectedHeight !== undefined
        ? Math.round(visionDefaults.expectedHeight)
        : session.geometry?.height;
  if (!(expectedWidth && expectedHeight && expectedWidth > 0 && expectedHeight > 0)) {
    expectedWidth = undefined;
    expectedHeight = undefined;
  }

  const coordText = `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}${unit === "percent" ? "%" : ""}`;
  const rawDesc = opts.description ?? visionDefaults?.description;
  const description =
    rawDesc && rawDesc.trim().length > 0 ? rawDesc.trim() : `point (${coordText})`;
  const label = `${longPress ? "longPress" : "click"}(${coordText})`;

  if (traceCtx) {
    traceCtx.args = {
      coords: [x, y],
      ...(unit ? { unit } : {}),
      ...(resolvedDurationMs !== undefined ? { durationMs: resolvedDurationMs } : {}),
      description,
    };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session);
      return ctx.runAction(
        session,
        "click",
        label,
        {
          kind: "device",
          op: "click_screen",
          body: {
            x,
            y,
            ...(unit ? { unit } : {}),
            description,
            ...(resolvedDurationMs !== undefined ? { duration_ms: resolvedDurationMs } : {}),
            ...(expectedWidth !== undefined && expectedHeight !== undefined
              ? { expected_width: expectedWidth, expected_height: expectedHeight }
              : {}),
          },
        },
        description,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executeClick(
  ctx: KernelContext,
  rawTarget: unknown,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  // 1. Coordinate tuple: tea.click([x, y], opts?)
  if (Array.isArray(rawTarget)) {
    const coords = parseArgOrThrow(ctx, CoordTupleSchema, rawTarget, "click");
    return dispatchCoordinateClick(
      ctx,
      session,
      coords[0],
      coords[1],
      rawOpts,
      undefined,
      traceCtx,
    );
  }

  // 2. Component short-hash ref: tea.click("@7k2mpq", opts?)
  if (typeof rawTarget === "string") {
    if (!session.provider.capabilities().supportsElementRef) {
      throw ctx.invalidArg(
        "click",
        `Element ref targeting is not supported on ${session.platform}.`,
      );
    }
    const ref = parseArgOrThrow(ctx, ElementRefSchema, rawTarget, "click");
    const opts = parseArgOrThrow(ctx, RefClickOptionsSchema, rawOpts ?? {}, "click");
    const longPress = opts.longPress ?? false;
    const timeoutMs = opts.timeoutMs ?? 0;
    const offset = opts.offset;
    const hasNonZeroOffset = offset !== undefined && (offset[0] !== 0 || offset[1] !== 0);
    const op = longPress ? "long_press" : "click_element";
    const offsetPart = hasNonZeroOffset ? `, offset=[${offset[0]},${offset[1]}]` : "";
    const label = `${longPress ? "longPress" : "click"}(${JSON.stringify(ref)}${offsetPart})`;

    if (traceCtx) {
      traceCtx.args = {
        ref,
        longPress,
        ...(opts.timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(offset !== undefined ? { offset } : {}),
      };
    }

    const signal = ctx.activeScope?.signal;
    return ctx.serializeSession(
      session,
      () => {
        throwIfCancelled(signal, session);
        return ctx.runAction(
          session,
          "click",
          label,
          {
            kind: "device",
            op,
            body: {
              ref,
              timeout_ms: timeoutMs,
              ...(longPress ? { duration_ms: Math.round(opts.durationMs ?? HOLD_MS) } : {}),
              ...(hasNonZeroOffset ? { offset_x: offset[0], offset_y: offset[1] } : {}),
            },
          },
          ref,
          traceCtx,
        );
      },
      traceCtx,
    );
  }

  // 3. Vision locate output OR Selector object
  if (rawTarget !== null && typeof rawTarget === "object") {
    const obj = rawTarget as Record<string, unknown>;
    let located: ReturnType<typeof extractLocateClickTarget> = null;
    try {
      located = extractLocateClickTarget(obj);
    } catch (err) {
      const devErr =
        err instanceof TeaError
          ? err
          : TeaError.failure(
              "vision_target_not_found",
              err instanceof Error ? err.message : String(err),
            );
      throw ctx.kernelError(devErr, "click");
    }
    if (located) {
      return dispatchCoordinateClick(
        ctx,
        session,
        located.x,
        located.y,
        rawOpts,
        {
          description: located.description,
          expectedWidth: located.expectedWidth,
          expectedHeight: located.expectedHeight,
        },
        traceCtx,
      );
    }

    const parsedSel = SelectorSchema.safeParse(obj);
    if (!parsedSel.success) {
      const hasUnknownKeys = parsedSel.error.issues.some((i) => i.code === "unrecognized_keys");
      const msg = formatZodError(obj, parsedSel.error, "click");
      if (hasUnknownKeys) throw ctx.invalidArg("click", msg);
      throw ctx.kernelError(TeaError.failure("invalid_selector", msg), "click");
    }
    const opts = parseArgOrThrow(ctx, SelectorClickOptionsSchema, rawOpts ?? {}, "click");

    const criteria = parsedSel.data;
    const desc = describeCriteria(criteria);
    let wired: Record<string, unknown>;
    try {
      wired = wireCriteria(criteria);
    } catch (err) {
      throw ctx.kernelError(
        TeaError.failure("invalid_selector", err instanceof Error ? err.message : String(err)),
        "click",
        desc,
      );
    }

    const includeSystemUi = opts.includeSystemUi ?? false;
    const longPress = opts.longPress ?? false;
    const timeoutMs = opts.timeoutMs ?? 0;
    const offset = opts.offset;
    const hasNonZeroOffset = offset !== undefined && (offset[0] !== 0 || offset[1] !== 0);
    const op = longPress ? "long_press" : "click_element";
    const offsetPart = hasNonZeroOffset ? `, offset=[${offset[0]},${offset[1]}]` : "";
    const label = `${longPress ? "longPress" : "click"}(${desc}${offsetPart})`;

    if (traceCtx) {
      traceCtx.args = {
        selector: sanitizeTraceValue(criteria),
        includeSystemUi,
        longPress,
        ...(opts.timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(offset !== undefined ? { offset } : {}),
      };
    }

    const signal = ctx.activeScope?.signal;
    return ctx.serializeSession(
      session,
      () => {
        throwIfCancelled(signal, session);
        return ctx.runAction(
          session,
          "click",
          label,
          {
            kind: "device",
            op,
            body: {
              selector: { ...wired, include_system_ui: includeSystemUi },
              timeout_ms: timeoutMs,
              ...(longPress ? { duration_ms: Math.round(opts.durationMs ?? HOLD_MS) } : {}),
              ...(hasNonZeroOffset ? { offset_x: offset[0], offset_y: offset[1] } : {}),
            },
          },
          desc,
          traceCtx,
        );
      },
      traceCtx,
    );
  }

  const fallback = ActionTargetSchema.safeParse(rawTarget);
  throw ctx.invalidArg(
    "click",
    fallback.success
      ? "click requires target (@ref, [x, y], Selector, or vision match)."
      : formatZodError(rawTarget, fallback.error, "click"),
  );
}

export async function executeTypeText(
  ctx: KernelContext,
  rawText: unknown,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();
  const caps = session.provider.capabilities();

  const [text, opts] = parseArgOrThrow(ctx, TypeTextArgsSchema, [rawText, rawOpts], "typeText");
  if (!caps.supportsInputAppend && opts?.append !== undefined) {
    throw ctx.invalidArg(
      "typeText",
      `typeText \`append\` is not supported on ${session.platform} (supportsInputAppend=false).`,
    );
  }
  if (text.length === 0 && isIosPlatform(session.platform)) {
    throw ctx.invalidArg(
      "typeText",
      `typeText requires a non-empty string on ${session.platform}; use a clear button or tea.pressKey("backspace", { count }).`,
    );
  }

  const append = opts?.append ?? false;
  if (traceCtx) {
    traceCtx.args = { text, ...(caps.supportsInputAppend ? { append } : {}) };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session);
      return ctx.runAction(
        session,
        "typeText",
        `typeText(${JSON.stringify(text)})`,
        {
          kind: "device",
          op: "type_text",
          body: { text, ...(caps.supportsInputAppend ? { append } : {}) },
        },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executeSetClipboard(
  ctx: KernelContext,
  rawText: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const [text] = parseArgOrThrow(ctx, SetClipboardArgsSchema, [rawText], "setClipboard");
  if (traceCtx) traceCtx.args = { text };

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session);
      return ctx.runAction(
        session,
        "setClipboard",
        `setClipboard(${JSON.stringify(text)})`,
        { kind: "set_clipboard", text },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executePressKey(
  ctx: KernelContext,
  rawKey: unknown,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const supportedKeys = session.provider.capabilities().supportedKeys;
  const keyParsed = PressKeySchema.safeParse(rawKey);
  if (!keyParsed.success) {
    throw ctx.invalidArg(
      "pressKey",
      `pressKey: [0]: Invalid key ${JSON.stringify(rawKey)}; supported keys on ${session.platform}: ${supportedKeys.join(", ") || "(none)"}.`,
    );
  }
  const [key, opts] = parseArgOrThrow(
    ctx,
    PressKeyArgsSchema,
    [keyParsed.data, rawOpts],
    "pressKey",
  );
  const count = opts?.count ?? 1;
  const label = count > 1 ? `pressKey(${key}, count=${count})` : `pressKey(${key})`;
  if (traceCtx) traceCtx.args = { key, count };

  if (!supportedKeys.includes(key)) {
    throw ctx.kernelError(
      TeaError.failure(
        "unsupported_key",
        `Key ${JSON.stringify(key)} is not supported on ${session.platform}. Supported keys: ${supportedKeys.join(", ") || "(none)"}.`,
      ),
      "pressKey",
    );
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session);
      return ctx.runAction(
        session,
        "pressKey",
        label,
        { kind: "press_key", key, count },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}
