import { HOLD_MS, isIosPlatform } from "../device/types.js";
import { TeaError } from "../errors.js";
import { PressKeySchema } from "../params.js";
import {
  type ClickRequest,
  ClickRequestSchema,
  PressKeyArgsSchema,
  parseOrThrow,
  SetClipboardArgsSchema,
  TypeTextArgsSchema,
} from "../protocol/index.js";
import type { Session } from "../session.js";
import type { TraceCallContext } from "./scope.js";
import { assertCoordRange, type KernelContext } from "./types.js";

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
  { point: [x, y], options: opts = {} }: Extract<ClickRequest, { kind: "point" }>,
  traceCtx?: TraceCallContext,
) {
  const unit = opts.unit;
  assertCoordRange(ctx, [x, y], unit, "click");

  const longPress = opts.longPress ?? false;
  const resolvedDurationMs =
    opts.durationMs !== undefined ? Math.round(opts.durationMs) : longPress ? HOLD_MS : undefined;

  let expectedWidth =
    opts.expectedWidth === undefined ? session.geometry?.width : Math.round(opts.expectedWidth);
  let expectedHeight =
    opts.expectedHeight === undefined ? session.geometry?.height : Math.round(opts.expectedHeight);
  if (!(expectedWidth && expectedHeight && expectedWidth > 0 && expectedHeight > 0)) {
    expectedWidth = undefined;
    expectedHeight = undefined;
  }

  const coordText = `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}${unit === "percent" ? "%" : ""}`;
  const rawDesc = opts.description;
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

export async function executeClick(ctx: KernelContext, raw: unknown, traceCtx?: TraceCallContext) {
  const session = ctx.requireSession();
  ctx.markTouched();
  const request = parseArgOrThrow(ctx, ClickRequestSchema, raw, "click");
  if (request.kind === "point") return dispatchCoordinateClick(ctx, session, request, traceCtx);
  const { ref, options: opts = {} } = request;
  if (!session.provider.capabilities().supportsElementRef) {
    throw ctx.invalidArg("click", `Element ref targeting is not supported on ${session.platform}.`);
  }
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
