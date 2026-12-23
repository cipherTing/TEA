import {
  compareStrings,
  formatAmbiguous,
  type GraphData,
  type MapNode,
  type NodeGroup,
  nodeStem,
  normalizeId,
  type ResolveOutcome,
  type StructuredRoutePath,
  type StructuredRouteResult,
  type StructuredRouteStep,
} from "./graph-types.js";
import type { FeatureKind, RouteKind } from "./params.js";

const MAX_ROUTE_EXPANSIONS = 4096;

function narrowCandidates(
  nodes: readonly MapNode[],
  cands: number[],
  preferGroup?: NodeGroup,
): ResolveOutcome {
  if (cands.length === 0) return { kind: "not_found" };
  if (cands.length === 1) {
    const only = cands[0];
    return only !== undefined ? { kind: "unique", idx: only } : { kind: "not_found" };
  }
  if (preferGroup) {
    const filtered = cands.filter((i) => nodes[i]?.group === preferGroup);
    if (filtered.length === 1 && filtered[0] !== undefined) {
      return { kind: "unique", idx: filtered[0] };
    }
  }
  return { kind: "ambiguous", cands };
}

export function resolveNode(data: GraphData, raw: string, preferGroup?: NodeGroup): ResolveOutcome {
  const query = normalizeId(raw.trim());
  if (!query) return { kind: "not_found" };

  const direct = data.byId.get(query);
  if (direct !== undefined) return { kind: "unique", idx: direct };

  const hasKnownPrefix =
    query.startsWith("pages/") || query.startsWith("features/") || query.startsWith("domain/");
  if (!hasKnownPrefix) {
    const prefixed: number[] = [];
    for (const prefix of ["pages/", "features/", "domain/"] as const) {
      const hit = data.byId.get(`${prefix}${query}`);
      if (hit !== undefined) prefixed.push(hit);
    }
    if (prefixed.length > 0) return narrowCandidates(data.nodes, prefixed, preferGroup);

    if (query.includes("/")) {
      const suffixLower = `/${query}`.toLowerCase();
      const suffixMatches: number[] = [];
      for (let idx = 0; idx < data.nodes.length; idx += 1) {
        if (data.nodes[idx]?.id.toLowerCase().endsWith(suffixLower)) {
          suffixMatches.push(idx);
        }
      }
      if (suffixMatches.length > 0) {
        return narrowCandidates(data.nodes, suffixMatches, preferGroup);
      }
    }
  }

  const qLower = query.toLowerCase();
  const exactMatches: number[] = [];
  for (let idx = 0; idx < data.nodes.length; idx += 1) {
    const node = data.nodes[idx];
    if (!node) continue;
    if (
      node.title.toLowerCase() === qLower ||
      nodeStem(node.id).toLowerCase() === qLower ||
      node.aliases.some((a) => a.toLowerCase() === qLower)
    ) {
      exactMatches.push(idx);
    }
  }
  return narrowCandidates(data.nodes, exactMatches, preferGroup);
}

function scoreNode(
  node: MapNode,
  q: string,
  routeFilter: RouteKind | null,
  kindFilter: FeatureKind | null,
): number {
  if (routeFilter && (node.group !== "page" || node.route !== routeFilter)) return 0;
  if (kindFilter && (node.group !== "feature" || node.featureKind !== kindFilter)) return 0;

  const idLow = node.id.toLowerCase();
  const titleLow = node.title.toLowerCase();
  if (idLow === q || titleLow === q) return 100;
  if (
    node.aliases.some((a) => a.toLowerCase() === q) ||
    node.tags.some((t) => t === q) ||
    (node.group === "page" && node.route === q) ||
    (node.group === "feature" && node.featureKind === q)
  ) {
    return 85;
  }
  if (idLow.includes(q) || titleLow.includes(q)) return 70;
  if (
    node.aliases.some((a) => a.toLowerCase().includes(q)) ||
    node.tags.some((t) => t.includes(q))
  ) {
    return 60;
  }
  if (node.unexplored.some((u) => u.toLowerCase().includes(q))) return 50;
  if ([...node.headings].some((h) => h.toLowerCase().includes(q))) return 40;
  if (node.summary?.toLowerCase().includes(q)) return 30;
  return 0;
}

export function searchNodes(
  data: GraphData,
  query: string,
  routeFilter: RouteKind | null,
  kindFilter: FeatureKind | null,
  limit: number,
): number[] {
  const q = query.trim().normalize("NFC").replace(/^#+/, "").trim().toLowerCase();
  if (!q) return [];
  const scored: Array<[number, number]> = [];
  for (let idx = 0; idx < data.nodes.length; idx += 1) {
    const node = data.nodes[idx];
    if (!node) continue;
    const score = scoreNode(node, q, routeFilter, kindFilter);
    if (score > 0) scored.push([score, idx]);
  }
  scored.sort((a, b) => {
    if (b[0] !== a[0]) return b[0] - a[0];
    return compareStrings(data.nodes[a[1]]?.id ?? "", data.nodes[b[1]]?.id ?? "");
  });
  return scored.slice(0, limit).map(([, idx]) => idx);
}

function resolvePageEndpoint(
  data: GraphData,
  field: "from" | "to",
  raw: string,
): { idx: number; id: string } {
  const res = resolveNode(data, raw, "page");
  if (res.kind === "ambiguous") {
    throw new Error(formatAmbiguous(data.nodes, field, raw, res.cands));
  }
  if (res.kind === "not_found") {
    throw new Error(`${field === "to" ? "target" : "source"} node not found: ${raw}`);
  }
  const node = data.nodes[res.idx];
  if (node?.group !== "page") {
    throw new Error(
      `${field} node \`${node?.id ?? raw}\` is not a page (tea.map.route() only supports pages/, not features/, domain/, or index)`,
    );
  }
  return { idx: res.idx, id: node.id };
}

type PathStep = [edgeIdx: number, nodeIdx: number];

function collectExcludedNodes(
  data: GraphData,
  excludeArgs: readonly string[],
  srcIdx: number,
  dstIdx: number,
): Set<number> {
  const excluded = new Set<number>();
  const missing: string[] = [];
  for (const ex of excludeArgs) {
    const r = resolveNode(data, ex, "page");
    if (r.kind === "not_found") {
      missing.push(ex);
      continue;
    }
    for (const idx of r.kind === "unique" ? [r.idx] : r.cands) {
      const node = data.nodes[idx];
      if (node?.group !== "page") {
        throw new Error(`exclude entry "${ex}" is not a page (${node?.id ?? ex}).`);
      }
      if (idx === srcIdx || idx === dstIdx) {
        const field = idx === srcIdx ? "from" : "to";
        throw new Error(`exclude entry "${ex}" matches ${field} page "${node.id}".`);
      }
      excluded.add(idx);
    }
  }
  if (missing.length) throw new Error(`Unknown exclude page(s): ${missing.join(", ")}`);
  return excluded;
}

function routeEdgePriority(kind: string): number {
  if (kind === "nav") return 0;
  if (kind === "lateral") return 1;
  if (kind === "back") return 2;
  return -1;
}

function findRoutesBfs(
  data: GraphData,
  srcIdx: number,
  dstIdx: number,
  excluded: ReadonlySet<number>,
  maxHops: number,
  maxAlt: number,
): PathStep[][] {
  const queue: Array<[number, PathStep[]]> = [[srcIdx, []]];
  const found: PathStep[][] = [];
  const seenNodeSequences = new Set<string>();
  const visits = new Map<number, number>([[srcIdx, maxAlt]]);
  let expansions = 0;
  let head = 0;

  while (head < queue.length && expansions < MAX_ROUTE_EXPANSIONS && found.length < maxAlt) {
    const entry = queue[head];
    head += 1;
    if (!entry) break;
    const [cur, pathSteps] = entry;
    expansions += 1;
    if (pathSteps.length >= maxHops) continue;

    const candidates: Array<[number, number, number]> = [];
    for (const ei of data.outEdges[cur] ?? []) {
      const e = data.edges[ei];
      if (!e) continue;
      const pri = routeEdgePriority(e.kind);
      if (pri < 0) continue;
      if (data.nodes[e.to]?.group !== "page" || excluded.has(e.to)) continue;
      if (e.to === srcIdx || pathSteps.some(([, n]) => n === e.to)) continue;
      candidates.push([pri, e.to, ei]);
    }

    candidates.sort((a, b) => {
      if (a[0] !== b[0]) return a[0] - b[0];
      return compareStrings(data.nodes[a[1]]?.id ?? "", data.nodes[b[1]]?.id ?? "");
    });

    const seenNext = new Set<number>();
    for (const [, nextNode, ei] of candidates) {
      if (seenNext.has(nextNode)) continue;
      seenNext.add(nextNode);
      const nextPath: PathStep[] = [...pathSteps, [ei, nextNode]];
      if (nextNode === dstIdx) {
        const sig = [srcIdx, ...nextPath.map(([, n]) => n)].join(",");
        if (!seenNodeSequences.has(sig)) {
          seenNodeSequences.add(sig);
          found.push(nextPath);
          if (found.length >= maxAlt) break;
        }
      } else if (nextPath.length < maxHops) {
        const count = visits.get(nextNode) ?? 0;
        if (count < maxAlt) {
          visits.set(nextNode, count + 1);
          queue.push([nextNode, nextPath]);
        }
      }
    }
  }
  return found;
}

function formatFoundRoutes(
  data: GraphData,
  srcIdx: number,
  fromId: string,
  found: readonly PathStep[][],
): { routes: StructuredRoutePath[]; report: string } {
  const lines: string[] = [];
  const routes: StructuredRoutePath[] = [];
  for (let idx = 0; idx < found.length; idx += 1) {
    const p = found[idx];
    if (!p) continue;
    if (idx > 0) lines.push("");
    const chain = [fromId, ...p.map(([, n]) => data.nodes[n]?.id ?? "")];
    lines.push(`route ${idx + 1} (${p.length} hops): ${chain.join(" -> ")}`);
    const steps: StructuredRouteStep[] = [];
    let prev = srcIdx;
    for (let stepIdx = 0; stepIdx < p.length; stepIdx += 1) {
      const step = p[stepIdx];
      if (!step) continue;
      const [ei, nextNode] = step;
      const edge = data.edges[ei];
      if (!edge) continue;
      const prevId = data.nodes[prev]?.id ?? "";
      const nextId = data.nodes[nextNode]?.id ?? "";
      const stepKind: StructuredRouteStep["kind"] =
        edge.kind === "lateral" ? "lateral" : edge.kind === "back" ? "back" : "nav";
      const kindNote = stepKind === "lateral" ? " [lateral]" : stepKind === "back" ? " [back]" : "";
      const status = data.nodes[nextNode]?.status;
      const statusNote = status && status !== "verified" ? ` (${status})` : "";
      lines.push(`${stepIdx + 1}. ${prevId} -> ${nextId}${statusNote}${kindNote}`);
      lines.push(`   action: ${edge.label ?? "(action not recorded; see source page doc)"}`);
      steps.push({
        from: prevId,
        to: nextId,
        kind: stepKind,
        ...(statusNote ? { status } : {}),
        ...(edge.label ? { action: edge.label } : {}),
      });
      prev = nextNode;
    }
    routes.push({ hops: p.length, nodes: chain, steps });
  }
  return { routes, report: lines.join("\n").trimEnd() };
}

export function computeRouteResult(
  data: GraphData,
  fromArg: string,
  toArg: string,
  maxHops = 6,
  alternatives = 1,
  excludeArgs: readonly string[] = [],
): StructuredRouteResult {
  const clampedHops = Math.min(12, Math.max(1, maxHops));
  const clampedAlt = Math.min(3, Math.max(1, alternatives));

  const dst = resolvePageEndpoint(data, "to", toArg);
  const src = resolvePageEndpoint(data, "from", fromArg);

  const excluded = collectExcludedNodes(data, excludeArgs, src.idx, dst.idx);
  if (src.idx === dst.idx) {
    return {
      from: src.id,
      to: dst.id,
      found: true,
      already_at: true,
      routes: [],
      report: `already_at: ${src.id}\nhops: 0`,
    };
  }

  const found = findRoutesBfs(data, src.idx, dst.idx, excluded, clampedHops, clampedAlt);
  if (found.length === 0) {
    return {
      from: src.id,
      to: dst.id,
      found: false,
      already_at: false,
      routes: [],
      report: `no_route: ${src.id} -> ${dst.id} (within maxHops=${clampedHops})\nhint: routing traverses verified \`## Navigation\` edges, layout lateral edges, and explicit back_action edges; use tea.map.inspect() to check intermediate nodes for unrecorded transitions.`,
    };
  }

  const formatted = formatFoundRoutes(data, src.idx, src.id, found);
  return {
    from: src.id,
    to: dst.id,
    found: true,
    already_at: false,
    routes: formatted.routes,
    report: formatted.report,
  };
}
