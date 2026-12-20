import { DeviceError, HOLD_MS, isIosPlatform } from "../device/types.js";
import { PressKeySchema, describeCriteria, wireCriteria } from "../params.js";
import {
  ActionTargetSchema,
  CoordClickOptionsSchema,
  CoordTupleSchema,
  ElementRefSchema,
  PressKeyArgsSchema,
  RefClickOptionsSchema,
  SelectorClickOptionsSchema,
  SelectorSchema,
  SetClipboardArgsSchema,
  TypeTextArgsSchema,
  formatZodError,
} from "../protocol/index.js";
import type { Session } from "../session.js";
import { extractLocateClickTarget } from "../vision.js";
import { KernelContext, TraceCallContext, sanitizeTraceValue } from "./types.js";

export function assertCoordRange(
  ctx: KernelContext,
  values: readonly number[],
  unit: "px" | "percent" | undefined,
  opName: string,
): void {
  if (unit === "percent") {
    if (values.some((v) => v < 0 || v > 100)) {
      throw ctx.invalidArg(opName, `${opName}: percent coordinates must be within 0..100.`);
    }
  } else if (values.some((v) => v < 0)) {
    throw ctx.invalidArg(opName, `${opName}: pixel coordinates must be non-negative.`);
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
  const parsedOpts = CoordClickOptionsSchema.safeParse(rawOpts ?? {});
  if (!parsedOpts.success) {
    throw ctx.invalidArg("click", formatZodError(rawOpts ?? {}, parsedOpts.error, "click"));
  }
  const opts = parsedOpts.data;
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
  const description = rawDesc && rawDesc.trim().length > 0 ? rawDesc.trim() : `point (${coordText})`;
  const label = `${longPress ? "longPress" : "click"}(${coordText})`;

  if (traceCtx) {
    traceCtx.args = {
      coords: [x, y],
      ...(unit ? { unit } : {}),
      ...(resolvedDurationMs !== undefined ? { durationMs: resolvedDurationMs } : {}),
      description,
    };
  }

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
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
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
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
    const parsed = CoordTupleSchema.safeParse(rawTarget);
    if (!parsed.success) {
      throw ctx.invalidArg("click", formatZodError(rawTarget, parsed.error, "click"));
    }
    return dispatchCoordinateClick(
      ctx,
      session,
      parsed.data[0],
      parsed.data[1],
      rawOpts,
      undefined,
      traceCtx,
    );
  }

  // 2. Component short-hash ref: tea.click("@7k2mpq", opts?)
  if (typeof rawTarget === "string") {
    if (!session.provider.capabilities().supportsElementRef) {
      throw ctx.invalidArg("click", `Element ref targeting is not supported on ${session.platform}.`);
    }
    const parsedRef = ElementRefSchema.safeParse(rawTarget);
    if (!parsedRef.success) {
      throw ctx.invalidArg("click", formatZodError(rawTarget, parsedRef.error, "click"));
    }
    const parsedOpts = RefClickOptionsSchema.safeParse(rawOpts ?? {});
    if (!parsedOpts.success) {
      throw ctx.invalidArg("click", formatZodError(rawOpts ?? {}, parsedOpts.error, "click"));
    }
    const ref = parsedRef.data;
    const opts = parsedOpts.data;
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

    return ctx.serializeSession(session, async () => {
      const out = await ctx.runAction(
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
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    }, traceCtx);
  }

  // 3. Vision locate output OR Selector object
  if (rawTarget !== null && typeof rawTarget === "object") {
    const obj = rawTarget as Record<string, unknown>;
    let located: ReturnType<typeof extractLocateClickTarget> = null;
    try {
      located = extractLocateClickTarget(obj);
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : DeviceError.failure("vision_target_not_found", err instanceof Error ? err.message : String(err));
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
      throw ctx.kernelError(new DeviceError("command", "invalid_selector", msg), "click");
    }
    const parsedOpts = SelectorClickOptionsSchema.safeParse(rawOpts ?? {});
    if (!parsedOpts.success) {
      throw ctx.invalidArg("click", formatZodError(rawOpts ?? {}, parsedOpts.error, "click"));
    }

    const criteria = parsedSel.data;
    const desc = describeCriteria(criteria);
    let wired: Record<string, unknown>;
    try {
      wired = wireCriteria(criteria);
    } catch (err) {
      throw ctx.kernelError(
        new DeviceError("command", "invalid_selector", err instanceof Error ? err.message : String(err)),
        "click",
        desc,
      );
    }

    const opts = parsedOpts.data;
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

    return ctx.serializeSession(session, async () => {
      const out = await ctx.runAction(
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
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    }, traceCtx);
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

  const parsed = TypeTextArgsSchema.safeParse([rawText, rawOpts]);
  if (!parsed.success) {
    throw ctx.invalidArg("typeText", formatZodError([rawText, rawOpts], parsed.error, "typeText"));
  }
  const [text, opts] = parsed.data;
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

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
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
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
}

export async function executeSetClipboard(
  ctx: KernelContext,
  rawText: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const parsed = SetClipboardArgsSchema.safeParse([rawText]);
  if (!parsed.success) {
    throw ctx.invalidArg("setClipboard", formatZodError([rawText], parsed.error, "setClipboard"));
  }
  const [text] = parsed.data;
  if (traceCtx) traceCtx.args = { text };

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
      session,
      "setClipboard",
      `setClipboard(${JSON.stringify(text)})`,
      { kind: "set_clipboard", text },
      undefined,
      traceCtx,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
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
  const optsCheck = PressKeyArgsSchema.safeParse([keyParsed.data, rawOpts]);
  if (!optsCheck.success) {
    throw ctx.invalidArg("pressKey", formatZodError([keyParsed.data, rawOpts], optsCheck.error, "pressKey"));
  }
  const [key, opts] = optsCheck.data;
  const count = opts?.count ?? 1;
  const label = count > 1 ? `pressKey(${key}, count=${count})` : `pressKey(${key})`;
  if (traceCtx) traceCtx.args = { key, count };

  if (!supportedKeys.includes(key)) {
    throw ctx.kernelError(
      DeviceError.failure(
        "unsupported_key",
        `Key ${JSON.stringify(key)} is not supported on ${session.platform}. Supported keys: ${supportedKeys.join(", ") || "(none)"}.`,
      ),
      "pressKey",
    );
  }

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
      session,
      "pressKey",
      label,
      { kind: "press_key", key, count },
      undefined,
      traceCtx,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
}
