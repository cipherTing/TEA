import path from "node:path";
import type { FeatureKind, MapEdgeType, RouteKind } from "./params.js";

export type MapOsFamily = "android" | "ios";
export type MapPlatform = "android" | "ios-simulator" | "ios-device";

export function normalizeMapOsFamily(raw: string | null | undefined): MapOsFamily | null {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "android") return "android";
  if (trimmed === "ios" || trimmed === "ios-simulator" || trimmed === "ios-device") {
    return "ios";
  }
  return null;
}

export type NodeGroup = "index" | "page" | "feature" | "domain";

export interface MapNode {
  id: string;
  group: NodeGroup;
  route: RouteKind;
  featureKind: FeatureKind | null;
  trigger: string | null;
  dismiss: string | null;
  status: string;
  updatedAt: string | null;
  sourceRun: string | null;
  title: string;
  parentId: string | null;
  backAction: string | null;
  aliases: string[];
  tags: string[];
  unexplored: string[];
  headings: Set<string>;
  summary: string | null;
}

export interface MapEdge {
  from: number;
  to: number;
  kind: MapEdgeType;
  label: string | null;
}

export interface AuditReport {
  errors: string[];
  warnings: string[];
  brokenLinks: string[];
  hierarchyMismatches: string[];
  orphanPages: string[];
  deadEndPages: string[];
  orphanFeatures: string[];
}

export interface StructuredRouteStep {
  /** Recorded status of the destination when it is not verified. */
  status?: string;
  from: string;
  to: string;
  kind: "nav" | "lateral" | "back";
  action?: string;
}

export interface StructuredRoutePath {
  hops: number;
  nodes: string[];
  steps: StructuredRouteStep[];
}

export interface StructuredRouteResult {
  from: string;
  to: string;
  found: boolean;
  already_at: boolean;
  routes: StructuredRoutePath[];
  report: string;
}

export interface FsAuditContext {
  structureErrors: string[];
  structureWarnings: string[];
  existingImages: Set<string>;
}

export type ResolveOutcome =
  { kind: "unique"; idx: number } | { kind: "ambiguous"; cands: number[] } | { kind: "not_found" };

export interface GraphData {
  readonly projectName: string;
  readonly projectDirName: string;
  readonly appId: string | null;
  readonly nodes: MapNode[];
  readonly edges: MapEdge[];
  readonly outEdges: number[][];
  readonly inEdges: number[][];
  readonly byId: Map<string, number>;
  readonly audit: AuditReport;
}

export function inferProjectPlatformFromName(
  name: string,
  caseInsensitive = false,
): MapOsFamily | null {
  const n = caseInsensitive ? name.normalize("NFC").toLowerCase() : name;
  if (n.endsWith("-ios") && n.slice(0, -"-ios".length).trim().length > 0) return "ios";
  if (n.endsWith("-android") && n.slice(0, -"-android".length).trim().length > 0) return "android";
  return null;
}

export function isValidProjectDirName(name: string): boolean {
  return inferProjectPlatformFromName(name, false) !== null;
}

export function projectDirNameError(name: string): string {
  const base = `project directory name must end with -android or -ios (e.g. projects/example-android); got: ${name}`;
  if (name.endsWith("-ios-simulator") || name.endsWith("-ios-device")) {
    return `${base} (archive directories use OS family -ios; ios-simulator and ios-device share projects/<project>-ios)`;
  }
  return base;
}

export function normalizeId(raw: string): string {
  const slash = raw.trim().normalize("NFC").replace(/\\/g, "/");
  const noLeading = slash.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return noLeading.endsWith(".md") ? noLeading.slice(0, -3) : noLeading;
}

export function nodeGroup(id: string): NodeGroup | null {
  if (id === "index") return "index";
  if (id.startsWith("pages/")) return "page";
  if (id.startsWith("features/")) return "feature";
  if (id.startsWith("domain/") || id.startsWith("notes/")) return "domain";
  return null;
}

export function deriveParentId(id: string): string | null {
  if (!id.startsWith("pages/")) return null;
  const slash = id.lastIndexOf("/");
  if (slash < 0) return null;
  const parent = id.slice(0, slash);
  return parent === "pages" ? null : parent;
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function appendToListMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function formatRouteSuffix(node: MapNode): string {
  if (node.group === "page" && node.route !== "page") {
    return ` (${node.route})`;
  }
  if (node.group === "feature" && node.featureKind) {
    return ` (${node.featureKind})`;
  }
  return "";
}

export function formatTagsSuffix(node: MapNode, showNonPageGroup: boolean): string {
  if (node.tags.length > 0) {
    return ` [${node.tags.join(", ")}]`;
  }
  if (showNonPageGroup && node.group !== "page") {
    return ` [${node.group}]`;
  }
  return "";
}

export function formatEdgeLabel(label: string | null): string {
  return label && label.length > 0 ? ` | ${label}` : "";
}

export function shortNodeLine(nodes: readonly MapNode[], idx: number): string {
  const n = nodes[idx];
  if (!n) return "";
  const routeTag = formatRouteSuffix(n);
  const tagSuffix = formatTagsSuffix(n, true);
  const parentTag = n.parentId ? ` (parent: ${n.parentId})` : "";
  const sumTag = n.summary ? ` — ${n.summary}` : "";
  return `${n.id}${routeTag}${tagSuffix}${parentTag}${sumTag}`;
}

export function formatAmbiguous(
  nodes: readonly MapNode[],
  field: string,
  raw: string,
  cands: readonly number[],
): string {
  const lines = [`${field} \`${raw}\` matched multiple candidate nodes; pass a full path:`];
  cands.slice(0, 10).forEach((idx, i) => {
    lines.push(`${i + 1}. ${shortNodeLine(nodes, idx)}`);
  });
  return lines.join("\n").trimEnd();
}

export function nodeStem(id: string): string {
  return path.posix.basename(id) || id;
}
