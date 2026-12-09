import type { TargetPlatform } from "../device/types.js";
import { MapCache } from "./cache.js";
import { MapInspectParams, MapOverviewParams, MapRouteParams } from "./params.js";

export { MapCache } from "./cache.js";
export * from "./params.js";
export * from "./frontmatter.js";
export * from "./parser.js";
export * from "./graph.js";

export interface MapRuntimeContext {
  activeWorkspace?: string | null;
  clientRoot?: string | null;
  activePlatform?: TargetPlatform | null;
  currentPage?: string | null;
  currentApp?: string | null;
}

export type MapHandlerResult =
  | { ok: true; report: string; data: Record<string, unknown> }
  | { ok: false; error: string };

export function handleMapOverview(
  cache: MapCache,
  p: MapOverviewParams,
  ctx: MapRuntimeContext,
): MapHandlerResult {
  try {
    const loaded = cache.loadOverview(
      p.workspace_root,
      p.project,
      ctx.activeWorkspace,
      ctx.clientRoot,
      ctx.currentApp ?? ctx.currentPage,
      ctx.activePlatform,
    );
    if (loaded.kind === "uninitialized") {
      const report = `App Map is not initialized under ${loaded.workspaceRoot}/projects/.\nCreate projects/<project>-<platform>/index.md and pages/*.md following the App Map guide before running tea.map.overview().`;
      return {
        ok: true,
        report,
        data: {
          initialized: false,
          workspace_root: loaded.workspaceRoot,
          report,
        },
      };
    }
    if (loaded.kind === "multiple") {
      const projectLines = loaded.projects.map((item) =>
        item.app_id
          ? `- ${item.project} (${item.app_id}) [${item.project_dir}]`
          : `- ${item.project} [${item.project_dir}]`,
      );
      const report = [
        `Multiple App Map projects found under ${loaded.workspaceRoot}/projects/ (${loaded.projects.length}):`,
        ...projectLines,
        'Pass { project: "<name-or-app-id>" } to tea.map.overview() / tea.map.inspect() / tea.map.route() to select one.',
      ].join("\n");
      return {
        ok: true,
        report,
        data: {
          initialized: true,
          multiple: true,
          workspace_root: loaded.workspaceRoot,
          projects: loaded.projects,
          report,
        },
      };
    }
    const report = loaded.graph.renderOverview(
      p.root ?? null,
      p.max_depth ?? 3,
      p.include_audit ?? false,
    );
    const pageCount = loaded.graph.nodes.filter((n) => n.group === "page").length;
    const featureCount = loaded.graph.nodes.filter((n) => n.group === "feature").length;
    const noteCount = loaded.graph.nodes.filter((n) => n.group === "note").length;
    const audit = p.include_audit ? loaded.graph.auditCounts() : null;
    return {
      ok: true,
      report,
      data: {
        initialized: true,
        project: loaded.graph.projectName,
        project_dir: `projects/${loaded.graph.projectDirName}`,
        ...(loaded.graph.appId ? { app_id: loaded.graph.appId } : {}),
        page_count: pageCount,
        feature_count: featureCount,
        note_count: noteCount,
        ...(audit ? { audit_errors: audit.errors, audit_warnings: audit.warnings } : {}),
        report,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function handleMapInspect(
  cache: MapCache,
  p: MapInspectParams,
  ctx: MapRuntimeContext,
): MapHandlerResult {
  try {
    const graph = cache.loadProject(
      p.workspace_root,
      p.project,
      ctx.activeWorkspace,
      ctx.clientRoot,
      ctx.currentApp ?? ctx.currentPage,
      ctx.activePlatform,
    );
    const report = graph.renderInspect(
      p.node ?? null,
      p.query ?? null,
      p.route ?? null,
      p.depth ?? 1,
      p.direction ?? "both",
      p.edge_types ?? null,
      p.limit ?? 10,
      p.kind ?? null,
    );
    return {
      ok: true,
      report,
      data: {
        project: graph.projectName,
        ...(graph.appId ? { app_id: graph.appId } : {}),
        report,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function handleMapRoute(
  cache: MapCache,
  p: MapRouteParams,
  ctx: MapRuntimeContext,
): MapHandlerResult {
  try {
    const graph = cache.loadProject(
      p.workspace_root,
      p.project,
      ctx.activeWorkspace,
      ctx.clientRoot,
      ctx.currentApp ?? ctx.currentPage,
      ctx.activePlatform,
    );
    const res = graph.routeResult(
      p.from,
      p.to,
      p.max_hops ?? 6,
      p.alternatives ?? 1,
      p.exclude ?? [],
    );
    return {
      ok: true,
      report: res.report,
      data: {
        project: graph.projectName,
        ...res,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
