import type { z } from "zod/v4";
import {
  handleMapInspect,
  handleMapOverview,
  handleMapRoute,
  type MapInspectResult,
  type MapOverviewResult,
  type MapRouteResult,
} from "../map/index.js";
import {
  MapInspectOptionsSchema,
  MapOverviewOptionsSchema,
  MapRouteOptionsSchema,
} from "../map/params.js";
import { formatZodError } from "../protocol/index.js";
import type { TraceCallContext } from "./scope.js";
import { type KernelContext, sanitizeTraceValue } from "./types.js";

function summarizeMapOverview(res: MapOverviewResult): Record<string, unknown> {
  if (!res.initialized) {
    return { initialized: false };
  }
  if ("multiple" in res) {
    return { initialized: true, multiple: true, project_count: res.projects.length };
  }
  return {
    initialized: true,
    project: res.project,
    page_count: res.page_count,
    feature_count: res.feature_count,
    domain_count: res.domain_count,
    ...(res.audit_errors !== undefined ? { audit_errors: res.audit_errors } : {}),
    ...(res.audit_warnings !== undefined ? { audit_warnings: res.audit_warnings } : {}),
  };
}

function summarizeMapInspect(res: MapInspectResult): Record<string, unknown> {
  return {
    project: res.project,
    report_chars: res.report.length,
  };
}

function summarizeMapRoute(res: MapRouteResult): Record<string, unknown> {
  const first = Array.isArray(res.routes) ? res.routes[0] : undefined;
  return {
    project: res.project,
    ...(res.found !== undefined ? { found: res.found } : {}),
    ...(res.already_at !== undefined ? { already_at: res.already_at } : {}),
    ...(first ? { hops: first.hops, nodes: first.nodes } : {}),
  };
}

async function runMapQuery<TSchema extends z.ZodObject<z.ZodRawShape>, TResult>(
  ctx: KernelContext,
  op: "map.overview" | "map.inspect" | "map.route",
  schema: TSchema,
  rawOpts: unknown,
  runner: (parsed: z.infer<TSchema>) => Promise<TResult>,
  summarize: (result: TResult) => Record<string, unknown>,
  traceCtx?: TraceCallContext,
): Promise<TResult> {
  const input = rawOpts ?? {};
  const parsed = schema.strict().safeParse(input);
  if (!parsed.success) {
    throw ctx.invalidArg(op, formatZodError(input, parsed.error, op));
  }
  if (traceCtx) traceCtx.args = sanitizeTraceValue(parsed.data);
  let data: TResult;
  try {
    data = await runner(parsed.data as z.infer<TSchema>);
  } catch (err) {
    throw ctx.invalidArg(op, err instanceof Error ? err.message : String(err));
  }
  if (traceCtx) traceCtx.result = summarize(data);
  return data;
}

export function executeMapOverview(
  ctx: KernelContext,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
): Promise<MapOverviewResult> {
  return runMapQuery(
    ctx,
    "map.overview",
    MapOverviewOptionsSchema,
    rawOpts,
    (parsed) => handleMapOverview(ctx.host.maps, parsed, ctx.host.mapContext()),
    summarizeMapOverview,
    traceCtx,
  );
}

export function executeMapInspect(
  ctx: KernelContext,
  rawOpts: unknown,
  traceCtx?: TraceCallContext,
): Promise<MapInspectResult> {
  return runMapQuery(
    ctx,
    "map.inspect",
    MapInspectOptionsSchema,
    rawOpts,
    (parsed) => handleMapInspect(ctx.host.maps, parsed, ctx.host.mapContext()),
    summarizeMapInspect,
    traceCtx,
  );
}

export function executeMapRoute(
  ctx: KernelContext,
  rawOpts: unknown,
  traceCtx?: TraceCallContext,
): Promise<MapRouteResult> {
  return runMapQuery(
    ctx,
    "map.route",
    MapRouteOptionsSchema,
    rawOpts,
    (parsed) => handleMapRoute(ctx.host.maps, parsed, ctx.host.mapContext()),
    summarizeMapRoute,
    traceCtx,
  );
}
