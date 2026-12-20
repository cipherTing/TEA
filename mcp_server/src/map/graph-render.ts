import path from "node:path";
import { resolveNode, searchNodes } from "./graph-router.js";
import {
  type AuditReport,
  appendToListMap,
  compareStrings,
  formatAmbiguous,
  formatEdgeLabel,
  formatRouteSuffix,
  formatTagsSuffix,
  type GraphData,
  type MapNode,
  shortNodeLine,
} from "./graph-types.js";
import type { FeatureKind, MapDirection, MapEdgeType, RouteKind } from "./params.js";

function appendAuditBucket(lines: string[], name: string, items: readonly string[]): void {
  if (items.length === 0) {
    lines.push(`- ${name}: 0`);
    return;
  }
  lines.push(`- ${name} (${items.length}):`);
  for (const item of items.slice(0, 20)) {
    lines.push(`  * ${item}`);
  }
  if (items.length > 20) {
    lines.push(`  * ... (+${items.length - 20} more)`);
  }
}

export function auditCounts(audit: AuditReport): { errors: number; warnings: number } {
  return {
    errors: audit.errors.length + audit.brokenLinks.length + audit.hierarchyMismatches.length,
    warnings:
      audit.warnings.length +
      audit.orphanPages.length +
      audit.deadEndPages.length +
      audit.orphanFeatures.length,
  };
}

function buildChildrenMap(data: GraphData): Map<number, number[]> {
  const childrenMap = new Map<number, number[]>();
  for (const edge of data.edges) {
    if (edge.kind === "parent") appendToListMap(childrenMap, edge.from, edge.to);
  }
  for (const list of childrenMap.values()) {
    list.sort((a, b) => compareStrings(data.nodes[a]?.id ?? "", data.nodes[b]?.id ?? ""));
  }
  return childrenMap;
}

function resolveOverviewRoots(
  data: GraphData,
  rootArg: string | null,
  childrenMap: ReadonlyMap<number, readonly number[]>,
): number[] {
  if (rootArg) {
    const res = resolveNode(data, rootArg, "page");
    if (res.kind === "unique") return [res.idx];
    if (res.kind === "ambiguous") {
      throw new Error(formatAmbiguous(data.nodes, "root", rootArg, res.cands));
    }
    throw new Error(`root node not found: ${rootArg}`);
  }

  const indexTargets = new Set<number>(
    data.edges.filter((e) => e.kind === "index").map((e) => e.to),
  );
  const rank = (entry: { n: MapNode; i: number }): number => {
    if (indexTargets.has(entry.i)) return 0;
    if (entry.n.route === "layout" || childrenMap.has(entry.i)) return 1;
    return 2;
  };
  return data.nodes
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => n.group === "page" && (n.parentId === null || !data.byId.has(n.parentId)))
    .sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return ra !== rb ? ra - rb : compareStrings(a.n.id, b.n.id);
    })
    .map(({ i }) => i);
}

function renderTreeNode(
  data: GraphData,
  idx: number,
  depth: number,
  maxDepth: number,
  childrenMap: ReadonlyMap<number, readonly number[]>,
  visited: Set<number>,
  out: string[],
): void {
  const node = data.nodes[idx];
  if (!node) return;
  const indent = "  ".repeat(depth);
  const routeTag = formatRouteSuffix(node);
  const tagSuffix = formatTagsSuffix(node, false);
  const statusTag = node.status !== "verified" ? ` (${node.status})` : "";
  const dateTag = node.updatedAt ? ` [${node.updatedAt}]` : "";

  const navInSources = new Set<number>();
  for (const ei of data.inEdges[idx] ?? []) {
    const edge = data.edges[ei];
    if (edge?.kind === "nav" && edge.from !== idx) {
      navInSources.add(edge.from);
    }
  }
  const entryTag = navInSources.size > 1 ? ` (multi_entry: ${navInSources.size})` : "";

  if (visited.has(idx)) {
    out.push(`${indent}- ${node.id}${routeTag}${tagSuffix}${dateTag} (cycle_ref)`);
    return;
  }
  visited.add(idx);

  const children = childrenMap.get(idx) ?? [];
  if (depth + 1 >= maxDepth && children.length > 0) {
    out.push(
      `${indent}- ${node.id}${routeTag}${tagSuffix}${statusTag}${entryTag}${dateTag} (+${children.length} children)`,
    );
    return;
  }
  out.push(`${indent}- ${node.id}${routeTag}${tagSuffix}${statusTag}${entryTag}${dateTag}`);
  for (const child of children) {
    renderTreeNode(data, child, depth + 1, maxDepth, childrenMap, visited, out);
  }
}

export function renderOverview(
  data: GraphData,
  rootArg: string | null = null,
  maxDepth = 3,
  includeAudit = false,
): string {
  const clampedDepth = Math.min(8, Math.max(1, maxDepth));
  const lines: string[] = [];
  const appTag = data.appId ? ` (${data.appId})` : "";
  lines.push(`project: ${data.projectName}${appTag} [projects/${data.projectDirName}]`);

  const pages = data.nodes.filter((n) => n.group === "page");
  const countByRoute = (route: RouteKind): number => pages.filter((n) => n.route === route).length;
  const stubCount = pages.filter((n) => n.status === "stub").length;
  const featureNodes = data.nodes.filter((n) => n.group === "feature");
  const domainNodes = data.nodes.filter((n) => n.group === "domain" && n.id.startsWith("domain/"));
  const navCount = data.edges.filter((e) => e.kind === "nav").length;
  const lateralCount = data.edges.filter((e) => e.kind === "lateral").length;

  lines.push(
    `stats: ${pages.length} pages (page: ${countByRoute("page")}, layout: ${countByRoute("layout")}, branch: ${countByRoute("branch")}, modal: ${countByRoute("modal")}, external: ${countByRoute("external")}; ${stubCount} stub), ${featureNodes.length} features, ${domainNodes.length} domain, ${navCount} nav_edges, ${lateralCount} lateral_edges`,
  );

  if (domainNodes.length > 0) {
    lines.push("", "domain:");
    for (const node of domainNodes) {
      const stem = path.posix.basename(node.id);
      const titleTag = node.title && node.title !== stem ? ` — ${node.title}` : "";
      lines.push(`- ${node.id}${titleTag}`);
    }
  }

  const childrenMap = buildChildrenMap(data);
  const roots = resolveOverviewRoots(data, rootArg, childrenMap);

  lines.push("", "tree:");
  if (roots.length === 0) {
    lines.push("- (empty)");
  } else {
    const visited = new Set<number>();
    for (const r of roots) {
      renderTreeNode(data, r, 0, clampedDepth, childrenMap, visited, lines);
    }
  }

  const frontier: string[] = [];
  for (const node of pages) {
    if (node.status === "stub") frontier.push(`- [stub] ${node.id}`);
    if (node.unexplored.length > 0) {
      frontier.push(`- ${node.id}: [${node.unexplored.join(", ")}]`);
    }
  }
  if (frontier.length > 0) {
    lines.push("", "frontier (unexplored):", ...frontier);
  }

  if (featureNodes.length > 0) {
    lines.push("", "features:");
    for (const node of featureNodes) {
      const kindTag = node.featureKind ? ` [${node.featureKind}]` : "";
      const dateTag = node.updatedAt ? ` [${node.updatedAt}]` : "";
      const sum = node.summary ? ` — ${node.summary}` : "";
      lines.push(`- ${node.id}${kindTag}${dateTag}${sum}`);
    }
  }

  if (includeAudit) {
    const a = data.audit;
    const counts = auditCounts(a);
    lines.push("", "audit:", `- summary: ${counts.errors} errors, ${counts.warnings} warnings`);
    appendAuditBucket(lines, "hierarchy_mismatches", a.hierarchyMismatches);
    appendAuditBucket(lines, "broken_links", a.brokenLinks);
    appendAuditBucket(lines, "errors", a.errors);
    appendAuditBucket(lines, "orphan_pages", a.orphanPages);
    appendAuditBucket(lines, "dead_end_pages", a.deadEndPages);
    appendAuditBucket(lines, "orphan_features", a.orphanFeatures);
    appendAuditBucket(lines, "warnings", a.warnings);
  }

  return lines.join("\n").trimEnd();
}

function collectDeeperHops(
  data: GraphData,
  centerIdx: number,
  depth: number,
  includeIn: boolean,
  includeOut: boolean,
  allowed: ReadonlySet<MapEdgeType>,
): string[] {
  const visited = new Set<number>([centerIdx]);
  const queue: Array<[number, number]> = [];

  const enqueueNeighbors = (nodeIdx: number, dist: number, pushLines?: string[]) => {
    const curId = data.nodes[nodeIdx]?.id ?? "";
    if (includeOut) {
      for (const ei of data.outEdges[nodeIdx] ?? []) {
        const e = data.edges[ei];
        if (!e || !allowed.has(e.kind) || e.to === centerIdx) continue;
        if (pushLines) {
          pushLines.push(
            `- [hop ${dist + 1}] ${curId} ->[${e.kind}] ${data.nodes[e.to]?.id ?? ""}${formatEdgeLabel(e.label)}`,
          );
        }
        if (!visited.has(e.to)) {
          visited.add(e.to);
          queue.push([e.to, dist + 1]);
        }
      }
    }
    if (includeIn) {
      for (const ei of data.inEdges[nodeIdx] ?? []) {
        const e = data.edges[ei];
        if (!e || !allowed.has(e.kind) || e.from === centerIdx) continue;
        if (pushLines) {
          pushLines.push(
            `- [hop ${dist + 1}] ${curId} <-[${e.kind}] ${data.nodes[e.from]?.id ?? ""}${formatEdgeLabel(e.label)}`,
          );
        }
        if (!visited.has(e.from)) {
          visited.add(e.from);
          queue.push([e.from, dist + 1]);
        }
      }
    }
  };

  enqueueNeighbors(centerIdx, 0);
  const deeperLines: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const item = queue[head];
    head += 1;
    if (!item || item[1] >= depth) continue;
    enqueueNeighbors(item[0], item[1], deeperLines);
  }
  return deeperLines;
}

function formatNeighborhood(
  data: GraphData,
  centerIdx: number,
  depth: number,
  direction: MapDirection,
  allowed: ReadonlySet<MapEdgeType>,
  headerNote: string | null,
): string {
  const node = data.nodes[centerIdx];
  if (!node) return "";
  const lines: string[] = [];
  if (headerNote) lines.push(headerNote);
  const tagSuffix = formatTagsSuffix(node, true);
  const statusTag = node.status !== "verified" ? ` (${node.status})` : "";
  lines.push(`node: ${node.id}${tagSuffix}${statusTag}`);
  if (node.group === "page") lines.push(`route: ${node.route}`);
  if (node.group === "feature") {
    if (node.featureKind) lines.push(`kind: ${node.featureKind}`);
    if (node.trigger) lines.push(`trigger: ${node.trigger}`);
    if (node.dismiss) lines.push(`dismiss: ${node.dismiss}`);
  }
  if (node.parentId) lines.push(`parent: ${node.parentId}`);
  if (node.backAction) lines.push(`back_action: ${node.backAction}`);
  if (node.aliases.length > 0) lines.push(`aliases: [${node.aliases.join(", ")}]`);
  if (node.tags.length > 0) lines.push(`tags: [${node.tags.join(", ")}]`);
  if (node.updatedAt) lines.push(`updated_at: ${node.updatedAt}`);
  if (node.sourceRun) lines.push(`source_run: ${node.sourceRun}`);
  if (node.summary) lines.push(`summary: ${node.summary}`);
  if (node.unexplored.length > 0) lines.push(`unexplored: [${node.unexplored.join(", ")}]`);

  if (depth === 0) return lines.join("\n").trimEnd();

  const includeIn = direction === "both" || direction === "in";
  const includeOut = direction === "both" || direction === "out";

  if (includeIn) {
    const edgesIn = (data.inEdges[centerIdx] ?? [])
      .map((ei) => data.edges[ei])
      .filter((e): e is NonNullable<typeof e> => e !== undefined && allowed.has(e.kind));
    if (edgesIn.length > 0) {
      lines.push("", `in (${edgesIn.length}):`);
      for (const e of edgesIn) {
        lines.push(`- <-[${e.kind}] ${data.nodes[e.from]?.id ?? ""}${formatEdgeLabel(e.label)}`);
      }
    }
  }

  if (includeOut) {
    const edgesOut = (data.outEdges[centerIdx] ?? [])
      .map((ei) => data.edges[ei])
      .filter((e): e is NonNullable<typeof e> => e !== undefined && allowed.has(e.kind));
    if (edgesOut.length > 0) {
      lines.push("", `out (${edgesOut.length}):`);
      for (const e of edgesOut) {
        lines.push(`- ->[${e.kind}] ${data.nodes[e.to]?.id ?? ""}${formatEdgeLabel(e.label)}`);
      }
    }
  }

  if (depth > 1) {
    const deeperLines = collectDeeperHops(data, centerIdx, depth, includeIn, includeOut, allowed);
    if (deeperLines.length > 0) {
      lines.push("", `hops_2_to_${depth} (${deeperLines.length}):`);
      lines.push(...deeperLines.slice(0, 40));
    }
  }

  return lines.join("\n").trimEnd();
}

function formatCandidateList(
  headerLines: readonly string[],
  nodes: readonly MapNode[],
  indices: readonly number[],
): string {
  if (indices.length === 0) return [...headerLines, "matches: 0"].join("\n");
  const lines = [...headerLines, `candidates (${indices.length}):`];
  indices.forEach((idx, i) => {
    lines.push(`${i + 1}. ${shortNodeLine(nodes, idx)}`);
  });
  return lines.join("\n").trimEnd();
}

export function renderInspect(
  data: GraphData,
  nodeArg: string | null = null,
  queryArg: string | null = null,
  routeArg: RouteKind | null = null,
  depth = 1,
  direction: MapDirection = "both",
  edgeTypes: readonly MapEdgeType[] | null = null,
  limit = 10,
  kindArg: FeatureKind | null = null,
): string {
  if (nodeArg !== null && (queryArg !== null || routeArg !== null || kindArg !== null)) {
    throw new Error(
      "node is mutually exclusive with query / route / kind; pass either node, or query / route / kind.",
    );
  }
  if (routeArg !== null && kindArg !== null) {
    throw new Error(
      "route and kind are mutually exclusive; route filters pages and kind filters features.",
    );
  }
  const clampedDepth = Math.min(3, Math.max(0, depth));
  const clampedLimit = Math.min(50, Math.max(1, limit));
  const allowedEdges = new Set<MapEdgeType>(
    edgeTypes && edgeTypes.length > 0 ? edgeTypes : ["parent", "nav", "lateral", "back", "feature"],
  );

  if (queryArg !== null) {
    const trimmed = queryArg.trim();
    if (!trimmed) throw new Error("query cannot be empty.");
    const ranked = searchNodes(data, trimmed, routeArg, kindArg, clampedLimit);
    const first = ranked[0];
    if (ranked.length === 1 && first !== undefined && clampedDepth > 0) {
      return formatNeighborhood(
        data,
        first,
        clampedDepth,
        direction,
        allowedEdges,
        `matched_by: query (${trimmed})`,
      );
    }
    const header = [`query: ${trimmed}`];
    if (routeArg) header.push(`route: ${routeArg}`);
    if (kindArg) header.push(`kind: ${kindArg}`);
    return formatCandidateList(header, data.nodes, ranked);
  }

  if (routeArg !== null) {
    const matches: number[] = [];
    for (let i = 0; i < data.nodes.length && matches.length < clampedLimit; i += 1) {
      const n = data.nodes[i];
      if (n?.group === "page" && n.route === routeArg) matches.push(i);
    }
    return formatCandidateList([`route: ${routeArg}`], data.nodes, matches);
  }

  if (kindArg !== null) {
    const matches: number[] = [];
    for (let i = 0; i < data.nodes.length && matches.length < clampedLimit; i += 1) {
      const n = data.nodes[i];
      if (n?.group === "feature" && n.featureKind === kindArg) matches.push(i);
    }
    return formatCandidateList([`kind: ${kindArg}`], data.nodes, matches);
  }

  if (nodeArg !== null) {
    const res = resolveNode(data, nodeArg);
    if (res.kind === "unique") {
      return formatNeighborhood(data, res.idx, clampedDepth, direction, allowedEdges, null);
    }
    if (res.kind === "ambiguous") {
      throw new Error(formatAmbiguous(data.nodes, "node", nodeArg, res.cands));
    }
    throw new Error(`node not found: ${nodeArg}`);
  }

  throw new Error(
    "provide node, query, route, or kind to inspect a page, feature, keyword, or kind.",
  );
}
