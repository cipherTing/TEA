import { z } from "zod/v4";
import { handleMapInspect, handleMapOverview, handleMapRoute } from "../map/index.js";
import {
  MapInspectOptionsSchema,
  MapOverviewOptionsSchema,
  MapRouteOptionsSchema,
} from "../map/params.js";
import { formatZodError } from "../protocol/index.js";
import { KernelContext, TraceCallContext, sanitizeTraceValue } from "./types.js";

function summarizeMapResult(
  op: "map.overview" | "map.inspect" | "map.route",
  sc: Record<string, unknown>,
): Record<string, unknown> {
  const reportLen = typeof sc.report === "string" ? sc.report.length : 0;
  if (op === "map.overview") {
    return {
      ...(sc.initialized !== undefined ? { initialized: sc.initialized } : {}),
      ...(sc.multiple !== undefined ? { multiple: sc.multiple } : {}),
      ...(Array.isArray(sc.projects) ? { project_count: sc.projects.length } : {}),
      ...(sc.project !== undefined ? { project: sc.project } : {}),
      ...(sc.page_count !== undefined ? { page_count: sc.page_count } : {}),
      ...(sc.feature_count !== undefined ? { feature_count: sc.feature_count } : {}),
      ...(sc.domain_count !== undefined ? { domain_count: sc.domain_count } : {}),
      ...(sc.audit_errors !== undefined ? { audit_errors: sc.audit_errors } : {}),
      ...(sc.audit_warnings !== undefined ? { audit_warnings: sc.audit_warnings } : {}),
    };
  }
  if (op === "map.inspect") {
    return {
      ...(sc.project !== undefined ? { project: sc.project } : {}),
      report_chars: reportLen,
    };
  }
  const routes = Array.isArray(sc.routes) ? (sc.routes as Array<Record<string, unknown>>) : [];
  const first = routes[0];
  return {
    ...(sc.project !== undefined ? { project: sc.project } : {}),
    ...(sc.found !== undefined ? { found: sc.found } : {}),
    ...(sc.already_at !== undefined ? { already_at: sc.already_at } : {}),
    ...(first && first.hops !== undefined ? { hops: first.hops } : {}),
    ...(first && Array.isArray(first.nodes) ? { nodes: first.nodes } : {}),
  };
}

function runMapQuery<T extends z.ZodObject<z.ZodRawShape>>(
  ctx: KernelContext,
  op: "map.overview" | "map.inspect" | "map.route",
  schema: T,
  rawOpts: unknown,
  runner: (parsed: z.infer<T>) => Record<string, unknown>,
  traceCtx?: TraceCallContext,
): Record<string, unknown> {
  const input = rawOpts ?? {};
  const parsed = schema.strict().safeParse(input);
  if (!parsed.success) {
    throw ctx.invalidArg(op, formatZodError(input, parsed.error, op));
  }
  if (traceCtx) traceCtx.args = sanitizeTraceValue(parsed.data);
  let data: Record<string, unknown>;
  try {
    data = runner(parsed.data as z.infer<T>);
  } catch (err) {
    throw ctx.invalidArg(op, err instanceof Error ? err.message : String(err));
  }
  if (traceCtx) traceCtx.result = summarizeMapResult(op, data);
  return data;
}

export function executeMapOverview(
  ctx: KernelContext,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  return runMapQuery(
    ctx,
    "map.overview",
    MapOverviewOptionsSchema,
    rawOpts,
    (parsed) => handleMapOverview(ctx.server.maps, parsed, ctx.server.mapContext()),
    traceCtx,
  );
}

export function executeMapInspect(
  ctx: KernelContext,
  rawOpts: unknown,
  traceCtx?: TraceCallContext,
) {
  return runMapQuery(
    ctx,
    "map.inspect",
    MapInspectOptionsSchema,
    rawOpts,
    (parsed) => handleMapInspect(ctx.server.maps, parsed, ctx.server.mapContext()),
    traceCtx,
  );
}

export function executeMapRoute(
  ctx: KernelContext,
  rawOpts: unknown,
  traceCtx?: TraceCallContext,
) {
  return runMapQuery(
    ctx,
    "map.route",
    MapRouteOptionsSchema,
    rawOpts,
    (parsed) => handleMapRoute(ctx.server.maps, parsed, ctx.server.mapContext()),
    traceCtx,
  );
}
