import { isIosPlatform } from "../device/types.js";
import { TeaError } from "../errors.js";
import type { RpcArgs } from "../protocol/method-specs.js";
import type { ClickRequest } from "../protocol/index.js";
import type { Session } from "../session.js";
import type { TraceCallContext } from "./scope.js";
import { assertCoordRange, type KernelContext } from "./types.js";

function throwIfCancelled(signal: AbortSignal | undefined, session: Session): void {
  if (signal?.aborted || session.closed) {
    throw TeaError.cancelled("Operation cancelled because the run or session ended.");
  }
}

function pressLabel(ms?: number): string {
  return ms === undefined ? "" : `, durationMs=${ms}`;
}

async function dispatchCoordinateClick(
  ctx: KernelContext,
  session: Session,
  { point: [x, y], options: opts = {} }: Extract<ClickRequest, { kind: "point" }>,
  traceCtx?: TraceCallContext,
) {
  const unit = opts.unit;
  assertCoordRange(ctx, [x, y], unit, "click");

  const resolvedDurationMs =
    opts.durationMs !== undefined ? Math.round(opts.durationMs) : undefined;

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
  const label = `click(${coordText}${pressLabel(resolvedDurationMs)})`;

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
  [request]: RpcArgs<"click">,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();
  if (request.kind === "point") return dispatchCoordinateClick(ctx, session, request, traceCtx);
  const { ref, options: opts = {} } = request;
  if (!session.provider.capabilities().supportsElementRef) {
    throw ctx.invalidArg("click", `Element ref targeting is not supported on ${session.platform}.`);
  }
  const timeoutMs = opts.timeoutMs ?? 0;
  const offset = opts.offset;
  const hasNonZeroOffset = offset !== undefined && (offset[0] !== 0 || offset[1] !== 0);
  const durationMs = opts.durationMs === undefined ? undefined : Math.round(opts.durationMs);
  const op = durationMs === undefined ? "click_element" : "long_press";
  const offsetPart = hasNonZeroOffset ? `, offset=[${offset[0]},${offset[1]}]` : "";
  const label = `click(${JSON.stringify(ref)}${offsetPart}${pressLabel(durationMs)})`;

  if (traceCtx) {
    traceCtx.args = {
      ref,
      ...(durationMs !== undefined ? { durationMs } : {}),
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
            ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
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
  [text, opts]: RpcArgs<"typeText">,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();
  const caps = session.provider.capabilities();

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
  [text]: RpcArgs<"setClipboard">,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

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
  [key, opts]: RpcArgs<"pressKey">,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const supportedKeys = session.provider.capabilities().supportedKeys;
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
