import { buildGraphData } from "./graph-builder.js";
import {
  auditCounts as computeAuditCounts,
  renderInspect as renderGraphInspect,
  renderOverview as renderGraphOverview,
} from "./graph-render.js";
import { computeRouteResult, resolveNode as resolveGraphNode } from "./graph-router.js";
import type {
  AuditReport,
  FsAuditContext,
  GraphData,
  MapEdge,
  MapNode,
  MapOsFamily,
  MapPlatform,
  NodeGroup,
  ResolveOutcome,
  StructuredRouteResult,
} from "./graph-types.js";
import type { FeatureKind, MapDirection, MapEdgeType, RouteKind } from "./params.js";
import type { ParsedDoc } from "./parser.js";

export {
  inferProjectPlatformFromName,
  isValidProjectDirName,
  normalizeMapOsFamily,
  projectDirNameError,
} from "./graph-types.js";
export type {
  AuditReport,
  FsAuditContext,
  GraphData,
  MapEdge,
  MapNode,
  MapOsFamily,
  MapPlatform,
  NodeGroup,
  ResolveOutcome,
  StructuredRouteResult,
};

export class ProjectGraph {
  readonly projectName: string;
  readonly projectDirName: string;
  readonly appId: string | null;
  readonly nodes: MapNode[];
  readonly edges: MapEdge[];
  readonly outEdges: number[][];
  readonly inEdges: number[][];
  readonly byId: Map<string, number>;
  readonly audit: AuditReport;

  private readonly data: GraphData;

  private constructor(data: GraphData) {
    this.data = data;
    this.projectName = data.projectName;
    this.projectDirName = data.projectDirName;
    this.appId = data.appId;
    this.nodes = data.nodes;
    this.edges = data.edges;
    this.outEdges = data.outEdges;
    this.inEdges = data.inEdges;
    this.byId = data.byId;
    this.audit = data.audit;
  }

  static build(
    fallbackName: string,
    rawDocs: readonly ParsedDoc[],
    fsCtx: FsAuditContext,
  ): ProjectGraph {
    return new ProjectGraph(buildGraphData(fallbackName, rawDocs, fsCtx));
  }

  renderOverview(rootArg: string | null = null, maxDepth = 3, includeAudit = false): string {
    return renderGraphOverview(this.data, rootArg, maxDepth, includeAudit);
  }

  auditCounts(): { errors: number; warnings: number } {
    return computeAuditCounts(this.audit);
  }

  renderInspect(
    nodeArg: string | null = null,
    queryArg: string | null = null,
    routeArg: RouteKind | null = null,
    depth = 1,
    direction: MapDirection = "both",
    edgeTypes: readonly MapEdgeType[] | null = null,
    limit = 10,
    kindArg: FeatureKind | null = null,
  ): string {
    return renderGraphInspect(
      this.data,
      nodeArg,
      queryArg,
      routeArg,
      depth,
      direction,
      edgeTypes,
      limit,
      kindArg,
    );
  }

  routeResult(
    fromArg: string,
    toArg: string,
    maxHops = 6,
    alternatives = 1,
    excludeArgs: readonly string[] = [],
  ): StructuredRouteResult {
    return computeRouteResult(this.data, fromArg, toArg, maxHops, alternatives, excludeArgs);
  }

  resolveNode(raw: string, preferGroup?: NodeGroup): ResolveOutcome {
    return resolveGraphNode(this.data, raw, preferGroup);
  }
}
