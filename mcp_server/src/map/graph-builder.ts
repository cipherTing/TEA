import path from "node:path";
import { isValidIsoDate, isValidSourceRun, type ScalarField } from "./frontmatter.js";
import {
  type AuditReport,
  appendToListMap,
  compareStrings,
  deriveParentId,
  type FsAuditContext,
  type GraphData,
  isValidProjectDirName,
  type MapEdge,
  type MapNode,
  type NodeGroup,
  nodeGroup,
  nodeStem,
  normalizeId,
  projectDirNameError,
} from "./graph-types.js";
import type { MapEdgeType, RouteKind } from "./params.js";
import { isImageTarget, type ParsedDoc, type ParsedLink } from "./parser.js";

const REQUIRED_PAGE_SECTIONS = [
  "Reference Screenshots",
  "UI Layout",
  "Capabilities",
  "Navigation",
] as const;
const ALLOWED_DOMAIN_IDS = new Set(["domain/glossary", "domain/rules"]);
const VALID_STATUSES = new Set(["verified", "stub", "broken"]);

interface BuildContext {
  readonly docs: readonly ParsedDoc[];
  readonly nodes: MapNode[];
  readonly edges: MapEdge[];
  readonly byId: Map<string, number>;
  readonly byStem: Map<string, number[]>;
  readonly parentOf: Array<number | null>;
  readonly existingImages: Set<string>;
  readonly referencedImages: Set<string>;
  readonly audit: AuditReport;
}

function validateScalarField(
  errors: string[],
  relPath: string,
  field: ScalarField,
  opts: {
    listMessage: string;
    emptyMessage?: string;
    requiredMessage?: string;
    checkValue?: (value: string, line: number) => string | null;
  },
): void {
  if (field.kind === "list") {
    errors.push(`${relPath}:${field.line ?? 1} ${opts.listMessage}`);
    return;
  }
  if (opts.requiredMessage && (field.kind !== "value" || field.value === null)) {
    const loc = field.line ? `${relPath}:${field.line}` : relPath;
    errors.push(`${loc} ${opts.requiredMessage}`);
    return;
  }
  if (opts.emptyMessage && field.kind === "empty") {
    errors.push(`${relPath}:${field.line ?? 1} ${opts.emptyMessage}`);
    return;
  }
  if (field.value !== null && opts.checkValue) {
    const err = opts.checkValue(field.value, field.line ?? 1);
    if (err) errors.push(err);
  }
}

function sortAndFilterDocs(rawDocs: readonly ParsedDoc[], audit: AuditReport): ParsedDoc[] {
  const sorted = [...rawDocs].sort((a, b) => compareStrings(normalizeId(a.id), normalizeId(b.id)));
  const docs: ParsedDoc[] = [];
  for (const doc of sorted) {
    if (nodeGroup(normalizeId(doc.id)) === null) {
      audit.warnings.push(
        `${doc.relPath} unexpected markdown file outside standard archive directories (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
      );
      continue;
    }
    docs.push(doc);
  }
  return docs;
}

function resolvePageRoute(doc: ParsedDoc, group: NodeGroup, errors: string[]): RouteKind {
  if (group !== "page") {
    if (doc.frontmatter.routeLine !== null) {
      errors.push(
        `${doc.relPath}:${doc.frontmatter.routeLine} route field is only allowed in pages/ documents`,
      );
    }
    return "page";
  }
  const ln = doc.frontmatter.routeLine ?? 1;
  switch (doc.frontmatter.route.kind) {
    case "omitted_or_empty":
      return "page";
    case "kind":
      return doc.frontmatter.route.route;
    case "explicit_page":
      errors.push(
        `${doc.relPath}:${ln} regular pages must omit route instead of declaring route: page`,
      );
      return "page";
    case "list":
      errors.push(`${doc.relPath}:${ln} route must be a scalar string, not a list`);
      return "page";
    case "invalid":
      errors.push(
        `${doc.relPath}:${ln} unsupported page route \`${doc.frontmatter.route.raw}\` (allowed: layout, branch, modal, external; omit for regular page)`,
      );
      return "page";
  }
}

function buildNodesAndIndexes(
  docs: readonly ParsedDoc[],
  fallbackName: string,
  audit: AuditReport,
): {
  nodes: MapNode[];
  byId: Map<string, number>;
  byStem: Map<string, number[]>;
  projectName: string;
  appId: string | null;
  hasIndex: boolean;
} {
  const nodes: MapNode[] = [];
  const byId = new Map<string, number>();
  const byStem = new Map<string, number[]>();
  let projectName = fallbackName;
  let appId: string | null = null;
  let hasIndex = false;

  for (const doc of docs) {
    const idNorm = normalizeId(doc.id);
    const group = nodeGroup(idNorm);
    if (group === null) continue;
    const idx = nodes.length;

    if (idNorm === "index") {
      hasIndex = true;
      if (doc.frontmatter.name) projectName = doc.frontmatter.name;
      if (doc.frontmatter.appId) appId = doc.frontmatter.appId;
    }
    for (const err of doc.frontmatter.errors) {
      audit.errors.push(err);
    }
    if (doc.frontmatter.deprecatedParentLine !== null) {
      audit.errors.push(
        `${doc.relPath}:${doc.frontmatter.deprecatedParentLine} YAML \`parent:\` field is deprecated; express hierarchy via directory nesting (pages/<parent>/<child>.md)`,
      );
    }

    const route = resolvePageRoute(doc, group, audit.errors);
    const aliases: string[] = [];
    for (const alias of doc.frontmatter.aliases) {
      const aliasNorm = alias.normalize("NFC");
      if (!aliases.includes(aliasNorm)) aliases.push(aliasNorm);
    }

    byId.set(idNorm, idx);
    appendToListMap(byStem, nodeStem(idNorm), idx);

    nodes.push({
      id: idNorm,
      group,
      route,
      featureKind:
        group === "feature" && doc.frontmatter.kind.state === "valid"
          ? doc.frontmatter.kind.value
          : null,
      trigger: group === "feature" ? doc.frontmatter.trigger.value : null,
      dismiss: group === "feature" ? doc.frontmatter.dismiss.value : null,
      status: doc.frontmatter.status.value ?? "verified",
      updatedAt: doc.frontmatter.updatedAt.value,
      sourceRun: doc.frontmatter.sourceRun.value,
      title: doc.title.normalize("NFC"),
      parentId: group === "page" ? deriveParentId(idNorm) : null,
      backAction: doc.frontmatter.backAction.value,
      aliases,
      tags: doc.frontmatter.tags.map((t) => t.normalize("NFC")),
      unexplored: doc.frontmatter.unexplored.map((u) => u.normalize("NFC")),
      headings: new Set([...doc.headings].map((h) => h.normalize("NFC"))),
      summary: doc.summary ? doc.summary.normalize("NFC") : null,
    });
  }

  return { nodes, byId, byStem, projectName, appId, hasIndex };
}

function validateIndexDoc(doc: ParsedDoc, audit: AuditReport): void {
  if (!doc.frontmatter.present) {
    audit.errors.push("index.md must include YAML frontmatter (required: name, app_id)");
  } else if (
    doc.frontmatter.errors.length === 0 &&
    (!doc.frontmatter.name || !doc.frontmatter.appId)
  ) {
    audit.errors.push("index.md name and app_id cannot be empty");
  }
}

function validateProvenance(doc: ParsedDoc, audit: AuditReport): void {
  validateScalarField(audit.errors, doc.relPath, doc.frontmatter.status, {
    listMessage: "status must be a scalar string, not a list",
    emptyMessage:
      "status cannot be an empty string (allowed: verified, stub, broken; omit for default)",
    checkValue: (v) =>
      VALID_STATUSES.has(v) ? null : `${doc.relPath} unsupported status \`${v}\``,
  });
  validateScalarField(audit.errors, doc.relPath, doc.frontmatter.updatedAt, {
    listMessage: "updated_at must be a YYYY-MM-DD scalar date, not a list",
    requiredMessage: "missing required field updated_at (format: YYYY-MM-DD)",
    checkValue: (v, ln) =>
      isValidIsoDate(v)
        ? null
        : `${doc.relPath}:${ln} updated_at \`${v}\` is not a valid calendar date (format: YYYY-MM-DD)`,
  });
  validateScalarField(audit.errors, doc.relPath, doc.frontmatter.sourceRun, {
    listMessage: "source_run must be a scalar string, not a list",
    requiredMessage:
      "missing required field source_run (format: runs/YYYY-MM-DD-<10 lowercase hex chars>)",
    checkValue: (v, ln) =>
      isValidSourceRun(v)
        ? null
        : `${doc.relPath}:${ln} invalid source_run \`${v}\` (expected runs/YYYY-MM-DD-<10 lowercase hex chars>)`,
  });
}

function processPageNode(srcIdx: number, doc: ParsedDoc, node: MapNode, ctx: BuildContext): void {
  const { audit, byId, nodes, parentOf, edges } = ctx;
  validateScalarField(audit.errors, doc.relPath, doc.frontmatter.backAction, {
    listMessage: "back_action must be a scalar string, not a list",
  });

  if (node.parentId !== null) {
    const selfName = path.posix.basename(node.id);
    const parentName = path.posix.basename(node.parentId);
    if (selfName === parentName && byId.has(node.parentId)) {
      audit.warnings.push(
        `${doc.relPath} duplicates sibling parent file ${node.parentId}.md; place child pages directly under ${node.parentId}/`,
      );
    }
  }

  if (node.route === "branch") {
    validateBranchParent(doc, node, nodes, byId, audit.hierarchyMismatches);
  }

  if (node.parentId === null) {
    if (node.backAction !== null && node.route !== "modal" && node.route !== "external") {
      audit.warnings.push(
        `${doc.relPath} top-level page/layout declares back_action with no fixed parent page, so tea.map.route() will not synthesize a back edge (declare route: modal / route: external, or remove back_action / move under a parent page)`,
      );
    }
    return;
  }

  const parentIdx = byId.get(node.parentId);
  const parentNode = parentIdx !== undefined ? nodes[parentIdx] : undefined;
  if (parentIdx === undefined || !parentNode) return;

  node.parentId = parentNode.id;
  parentOf[srcIdx] = parentIdx;
  edges.push({ from: parentIdx, to: srcIdx, kind: "parent", label: null });
  if (node.backAction !== null) {
    edges.push({ from: srcIdx, to: parentIdx, kind: "back", label: node.backAction });
  }
}

function validateBranchParent(
  doc: ParsedDoc,
  node: MapNode,
  nodes: readonly MapNode[],
  byId: ReadonlyMap<string, number>,
  mismatches: string[],
): void {
  if (node.parentId === null) {
    mismatches.push(
      `${doc.relPath} route: branch cannot be placed at top-level pages/; it must be a direct child of a route: layout directory`,
    );
    return;
  }
  const pIdx = byId.get(node.parentId);
  const parentNode = pIdx !== undefined ? nodes[pIdx] : undefined;
  if (!parentNode) {
    mismatches.push(
      `${doc.relPath} route: branch parent page [[${node.parentId}]] does not exist to verify route: layout`,
    );
    return;
  }
  if (parentNode.route !== "layout") {
    mismatches.push(
      `${doc.relPath} route: branch direct parent page [[${parentNode.id}]] has route \`${parentNode.route}\`, expected \`layout\``,
    );
  }
}

function processFeatureNode(doc: ParsedDoc, node: MapNode, audit: AuditReport): void {
  if (node.id.split("/").length > 2) {
    audit.hierarchyMismatches.push(
      `${doc.relPath} features/ must be flat (features/<name>.md); nested subdirectories are not allowed`,
    );
  }
  if (doc.frontmatter.backAction.line !== null) {
    audit.errors.push(
      `${doc.relPath}:${doc.frontmatter.backAction.line} back_action field is forbidden in features/ documents`,
    );
  }
  const fmKind = doc.frontmatter.kind;
  if (fmKind.state === "list") {
    audit.errors.push(`${doc.relPath}:${fmKind.lineNo} kind must be a scalar string, not a list`);
  } else if (fmKind.state === "empty_quoted") {
    audit.errors.push(
      `${doc.relPath}:${fmKind.lineNo} kind cannot be an empty string (allowed: panel, section, overlay; optional)`,
    );
  } else if (fmKind.state === "invalid") {
    audit.errors.push(
      `${doc.relPath}:${fmKind.lineNo} unsupported feature kind \`${fmKind.value}\` (allowed: panel, section, overlay)`,
    );
  }
  validateScalarField(audit.errors, doc.relPath, doc.frontmatter.trigger, {
    listMessage: "trigger must be a scalar string, not a list",
    emptyMessage: "trigger cannot be an empty string (omit when unused)",
  });
  validateScalarField(audit.errors, doc.relPath, doc.frontmatter.dismiss, {
    listMessage: "dismiss must be a scalar string, not a list",
    emptyMessage: "dismiss cannot be an empty string (omit when unused)",
  });
}

function validateNonFeatureFields(doc: ParsedDoc, audit: AuditReport): void {
  if (doc.frontmatter.kindLine !== null) {
    audit.errors.push(
      `${doc.relPath}:${doc.frontmatter.kindLine} kind field is only allowed in features/ documents`,
    );
  }
  if (doc.frontmatter.trigger.line !== null) {
    audit.errors.push(
      `${doc.relPath}:${doc.frontmatter.trigger.line} trigger field is only allowed in features/ documents`,
    );
  }
  if (doc.frontmatter.dismiss.line !== null) {
    audit.errors.push(
      `${doc.relPath}:${doc.frontmatter.dismiss.line} dismiss field is only allowed in features/ documents`,
    );
  }
}

function validateDocBodyAndSections(doc: ParsedDoc, node: MapNode, audit: AuditReport): void {
  for (const ln of doc.fencedHtmlLines) {
    audit.errors.push(`${doc.relPath}:${ln} do not wrap UI layout HTML in code fences`);
  }
  for (const ln of doc.blankLinesInDiv) {
    audit.errors.push(
      `${doc.relPath}:${ln} blank lines are forbidden inside HTML layout <div> blocks`,
    );
  }
  for (const ln of doc.wikilinksInDiv) {
    audit.errors.push(`${doc.relPath}:${ln} Wikilinks are not allowed inside HTML blocks`);
  }
  if (doc.unclosedDivLine !== null) {
    audit.errors.push(`${doc.relPath}:${doc.unclosedDivLine} unclosed HTML layout <div> tag`);
  }
  if (node.status === "stub") return;

  if (node.group === "page" && node.route !== "external") {
    for (const sec of REQUIRED_PAGE_SECTIONS) {
      if (!doc.h2Headings.has(sec)) {
        audit.errors.push(`${doc.relPath} missing required section \`## ${sec}\``);
      }
    }
    if (doc.h2Headings.has("UI Layout") && !doc.uiHasBareDiv) {
      audit.errors.push(`${doc.relPath} \`## UI Layout\` is missing a bare <div> layout wireframe`);
    }
    if (doc.imageEmbedCount === 0) {
      audit.errors.push(`${doc.relPath} must embed at least 1 reference screenshot`);
    }
  } else if (node.group === "feature" && doc.h2Headings.has("UI Layout") && !doc.uiHasBareDiv) {
    audit.errors.push(`${doc.relPath} \`## UI Layout\` is missing a bare <div> layout wireframe`);
  }

  if (doc.imageEmbedCount > 3) {
    const hint =
      node.group === "page"
        ? `consider splitting subviews or panels into ${node.id}/ or features/ and deleting unused screenshot copies`
        : "consider splitting or trimming screenshots and deleting unused copies";
    audit.warnings.push(
      `${doc.relPath} embeds ${doc.imageEmbedCount} reference screenshots (recommended <= 3); ${hint}`,
    );
  }
}

function processDomainNode(doc: ParsedDoc, audit: AuditReport): void {
  if (doc.id.startsWith("notes/")) {
    const alreadyReported =
      audit.errors.some((e) => e.includes("deprecated notes/ directory")) ||
      audit.hierarchyMismatches.some((e) => e.includes("deprecated notes/ directory"));
    if (!alreadyReported) {
      audit.errors.push(
        `${doc.relPath} deprecated notes/ directory; migrate domain terms to domain/glossary.md, cross-page rules/guardrails to domain/rules.md, single-page interaction contracts to \`## Interaction Constraints\` in pages/ or features/ (or app-wide UI contracts to \`## Global Interaction Constraints\` in index.md), then delete notes/`,
      );
    }
  } else if (doc.id.startsWith("domain/")) {
    const slashCount = doc.id.split("/").length - 1;
    if (slashCount === 1 && !ALLOWED_DOMAIN_IDS.has(doc.id)) {
      audit.errors.push(
        `${doc.relPath} domain/ only allows glossary.md and rules.md; unsupported file (group sub-domains with ## headings inside glossary.md or rules.md)`,
      );
    }
  }
  if (doc.frontmatter.backAction.line !== null) {
    audit.errors.push(
      `${doc.relPath}:${doc.frontmatter.backAction.line} back_action field is forbidden in domain/ documents`,
    );
  }
}

function processSingleLink(
  srcIdx: number,
  doc: ParsedDoc,
  node: MapNode,
  link: ParsedLink,
  ctx: BuildContext,
): void {
  const { audit, nodes, byId, byStem, existingImages, referencedImages, edges } = ctx;

  if (link.isEmbed && isImageTarget(link.filePart)) {
    const imgNorm = link.filePart
      .trim()
      .normalize("NFC")
      .replace(/\\/g, "/")
      .replace(/^(\.\/)+/, "");
    if (!imgNorm.startsWith("screenshots/")) {
      audit.errors.push(
        `${doc.relPath}:${link.lineNo} image embeds must use screenshots/ path; got ![[${imgNorm}]]`,
      );
    } else if (!existingImages.has(imgNorm)) {
      audit.brokenLinks.push(
        `${doc.relPath}:${link.lineNo} embedded image file not found: ![[${imgNorm}]]`,
      );
    } else {
      referencedImages.add(imgNorm);
    }
    return;
  }

  const anchorNorm = link.anchorPart ? link.anchorPart.normalize("NFC") : null;
  if (!link.filePart) {
    if (anchorNorm && !anchorNorm.startsWith("^") && !node.headings.has(anchorNorm)) {
      audit.brokenLinks.push(
        `${doc.relPath}:${link.lineNo} heading #${anchorNorm} does not exist in this document`,
      );
    }
    return;
  }

  const targetNorm = normalizeId(link.filePart);
  if (!targetNorm.includes("/") && targetNorm !== "index") {
    const firstIdx = byStem.get(targetNorm)?.[0];
    const firstNode = firstIdx !== undefined ? nodes[firstIdx] : undefined;
    if (firstNode) {
      audit.errors.push(
        `${doc.relPath}:${link.lineNo} directory prefix is required; rewrite [[${link.filePart}]] as [[${firstNode.id}]]`,
      );
    } else {
      audit.brokenLinks.push(`${doc.relPath}:${link.lineNo} broken link [[${link.rawTarget}]]`);
    }
    return;
  }

  const dstIdx = byId.get(targetNorm);
  const dstNode = dstIdx !== undefined ? nodes[dstIdx] : undefined;
  if (dstIdx === undefined || !dstNode) {
    audit.brokenLinks.push(`${doc.relPath}:${link.lineNo} broken link [[${link.rawTarget}]]`);
    return;
  }

  if (anchorNorm && !anchorNorm.startsWith("^") && !dstNode.headings.has(anchorNorm)) {
    audit.brokenLinks.push(
      `${doc.relPath}:${link.lineNo} heading anchor does not exist: [[${link.rawTarget}]]`,
    );
  }

  // Intentionally do NOT mutate dstNode.aliases from another doc's wikilink display text
  // to avoid cross-document alias/ambiguity pollution.
  if (node.group === "feature" && dstNode.group === "page" && !link.isEmbed) {
    audit.errors.push(
      `${doc.relPath}:${link.lineNo} features/ cannot link back to pages/ (forbidden [[${link.rawTarget}]]); mount features one-way from the host page under \`## Capabilities\` and record cross-page transitions under \`## Navigation\``,
    );
    return;
  }
  if (node.group === "page" && !link.isEmbed && link.inJumpsSection) {
    if (dstNode.group === "feature") {
      audit.errors.push(
        `${doc.relPath}:${link.lineNo} \`## Navigation\` is strictly for Page -> Page transitions; do not link feature doc [[${link.rawTarget}]] here (link it under \`## Capabilities\`)`,
      );
    } else if (dstNode.group === "domain") {
      audit.errors.push(
        `${doc.relPath}:${link.lineNo} \`## Navigation\` is strictly for Page -> Page transitions; do not link domain doc [[${link.rawTarget}]] here (reference it under \`## Capabilities\` or \`## Interaction Constraints\`)`,
      );
    }
  }

  const edgeKind = classifyEdgeKind(node.group, dstNode.group, link);
  if (!edgeKind) return;
  const label = link.triggerText ?? (anchorNorm ? `#${anchorNorm}` : null);
  edges.push({ from: srcIdx, to: dstIdx, kind: edgeKind, label });
}

function classifyEdgeKind(
  srcGroup: NodeGroup,
  dstGroup: NodeGroup,
  link: ParsedLink,
): MapEdgeType | null {
  if (link.isEmbed) return "embed";
  if (srcGroup === "index") return "index";
  if (srcGroup === "domain" || dstGroup === "domain") return "domain";
  if (srcGroup === "feature" || dstGroup === "feature") return "feature";
  if (dstGroup === "page" && link.inJumpsSection) return "nav";
  return null;
}

function checkLayoutChildren(
  nodes: readonly MapNode[],
  docs: readonly ParsedDoc[],
  parentOf: readonly (number | null)[],
  audit: AuditReport,
): void {
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    const doc = docs[idx];
    if (
      !node ||
      !doc ||
      node.group !== "page" ||
      node.status === "stub" ||
      node.route !== "layout"
    ) {
      continue;
    }
    const hasLayoutChild = nodes.some(
      (child, cIdx) =>
        parentOf[cIdx] === idx && (child.route === "branch" || child.route === "layout"),
    );
    if (!hasLayoutChild) {
      audit.warnings.push(
        `${doc.relPath} declares route: layout (non-stub) but has no direct branch or nested layout child pages`,
      );
    }
  }
}

function synthesizeLateralEdges(
  nodes: readonly MapNode[],
  parentOf: readonly (number | null)[],
  edges: MapEdge[],
): void {
  const layoutChildren = new Map<number, number[]>();
  for (let childIdx = 0; childIdx < parentOf.length; childIdx += 1) {
    const pIdx = parentOf[childIdx] ?? null;
    const childNode = nodes[childIdx];
    if (
      pIdx !== null &&
      childNode &&
      (childNode.route === "branch" || childNode.route === "layout")
    ) {
      appendToListMap(layoutChildren, pIdx, childIdx);
    }
  }
  for (const peers of layoutChildren.values()) {
    peers.sort((a, b) => compareStrings(nodes[a]?.id ?? "", nodes[b]?.id ?? ""));
  }

  const explicitNav = new Set<string>();
  const navTrigger = new Map<string, string>();
  for (const e of edges) {
    if (e.kind !== "nav") continue;
    const key = `${e.from}->${e.to}`;
    explicitNav.add(key);
    if (e.label && !navTrigger.has(key)) {
      navTrigger.set(key, e.label);
    }
  }

  for (let u = 0; u < nodes.length; u += 1) {
    const nodeU = nodes[u];
    if (nodeU?.group !== "page" || (nodeU.route !== "branch" && nodeU.route !== "layout")) {
      continue;
    }
    addLateralEdgesForNode(u, nodes, parentOf, layoutChildren, explicitNav, navTrigger, edges);
  }
}

function addLateralEdgesForNode(
  startIdx: number,
  nodes: readonly MapNode[],
  parentOf: readonly (number | null)[],
  layoutChildren: ReadonlyMap<number, readonly number[]>,
  explicitNav: ReadonlySet<string>,
  navTrigger: ReadonlyMap<string, string>,
  edges: MapEdge[],
): void {
  const seenPeers = new Set<number>();
  let cur = startIdx;
  while (true) {
    const layoutIdx = parentOf[cur] ?? null;
    const layoutNode = layoutIdx !== null ? nodes[layoutIdx] : undefined;
    if (layoutIdx === null || !layoutNode || layoutNode.route !== "layout") break;
    const peers = layoutChildren.get(layoutIdx) ?? [];
    for (const peer of peers) {
      if (peer === cur || peer === startIdx || explicitNav.has(`${startIdx}->${peer}`)) continue;
      if (seenPeers.has(peer)) continue;
      seenPeers.add(peer);
      const trig = navTrigger.get(`${layoutIdx}->${peer}`);
      const label = trig ? `${trig} (via ${layoutNode.id})` : `via ${layoutNode.id}`;
      edges.push({ from: startIdx, to: peer, kind: "lateral", label });
    }
    cur = layoutIdx;
  }
}

function buildAdjacency(
  nodeCount: number,
  edges: readonly MapEdge[],
): { outEdges: number[][]; inEdges: number[][] } {
  const outEdges: number[][] = Array.from({ length: nodeCount }, () => []);
  const inEdges: number[][] = Array.from({ length: nodeCount }, () => []);
  for (let ei = 0; ei < edges.length; ei += 1) {
    const edge = edges[ei];
    if (!edge) continue;
    outEdges[edge.from]?.push(ei);
    inEdges[edge.to]?.push(ei);
  }
  return { outEdges, inEdges };
}

function auditGraphTopology(
  nodes: readonly MapNode[],
  edges: readonly MapEdge[],
  outEdges: readonly (readonly number[])[],
  inEdges: readonly (readonly number[])[],
  audit: AuditReport,
): void {
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    if (!node) continue;
    const incoming = inEdges[idx] ?? [];
    const outgoing = outEdges[idx] ?? [];

    if (node.group === "feature") {
      const hasHostPage = incoming.some((ei) => {
        const edge = edges[ei];
        return edge?.kind === "feature" && nodes[edge.from]?.group === "page";
      });
      if (!hasHostPage) audit.orphanFeatures.push(node.id);
      continue;
    }
    if (node.group !== "page") continue;

    const hasKnownEntry = incoming.some((ei) => {
      const edge = edges[ei];
      return (
        edge !== undefined && edge.from !== idx && (edge.kind === "nav" || edge.kind === "index")
      );
    });
    if (!hasKnownEntry) audit.orphanPages.push(node.id);

    const hasOutRoute = outgoing.some((ei) => {
      const edge = edges[ei];
      return (
        edge !== undefined &&
        edge.to !== idx &&
        (edge.kind === "nav" || edge.kind === "back" || edge.kind === "lateral")
      );
    });
    const exemptDeadEnd =
      node.status === "stub" ||
      node.route === "external" ||
      (node.route === "modal" && node.parentId === null);
    if (!exemptDeadEnd && !hasOutRoute) {
      audit.deadEndPages.push(node.id);
    }
  }
}

export function buildGraphData(
  fallbackName: string,
  rawDocs: readonly ParsedDoc[],
  fsCtx: FsAuditContext,
): GraphData {
  const audit: AuditReport = {
    errors: [],
    warnings: [...fsCtx.structureWarnings],
    brokenLinks: [],
    hierarchyMismatches: [...fsCtx.structureErrors],
    orphanPages: [],
    deadEndPages: [],
    orphanFeatures: [],
  };

  const docs = sortAndFilterDocs(rawDocs, audit);
  const existingImages = new Set([...fsCtx.existingImages].map((img) => img.normalize("NFC")));

  if (!isValidProjectDirName(fallbackName)) {
    audit.errors.push(projectDirNameError(fallbackName));
  }

  const { nodes, byId, byStem, projectName, appId, hasIndex } = buildNodesAndIndexes(
    docs,
    fallbackName,
    audit,
  );
  if (!hasIndex) {
    audit.errors.push("missing project entry file index.md");
  }

  const ctx: BuildContext = {
    docs,
    nodes,
    edges: [],
    byId,
    byStem,
    parentOf: new Array<number | null>(nodes.length).fill(null),
    existingImages,
    referencedImages: new Set<string>(),
    audit,
  };

  for (let srcIdx = 0; srcIdx < docs.length; srcIdx += 1) {
    const doc = docs[srcIdx];
    const node = nodes[srcIdx];
    if (!doc || !node) continue;

    if (doc.id === "index") validateIndexDoc(doc, audit);
    if (node.group === "page" || node.group === "feature") {
      validateProvenance(doc, audit);
      validateDocBodyAndSections(doc, node, audit);
    }
    if (node.group === "page") processPageNode(srcIdx, doc, node, ctx);
    else if (node.group === "feature") processFeatureNode(doc, node, audit);
    else if (node.group === "domain") processDomainNode(doc, audit);

    if (node.group !== "feature") validateNonFeatureFields(doc, audit);

    for (const ln of doc.emptyWikilinkLines) {
      audit.brokenLinks.push(`${doc.relPath}:${ln} empty Wikilink [[]]`);
    }
    for (const link of doc.links) {
      processSingleLink(srcIdx, doc, node, link, ctx);
    }
  }

  for (const img of [...existingImages].sort()) {
    if (!ctx.referencedImages.has(img)) {
      audit.warnings.push(
        `unreferenced orphan screenshot: ${img} (projects/.../screenshots/ holds reference copies only; originals remain in runs/<run_id>/shots/; delete or reference it)`,
      );
    }
  }

  checkLayoutChildren(nodes, docs, ctx.parentOf, audit);
  synthesizeLateralEdges(nodes, ctx.parentOf, ctx.edges);
  const { outEdges, inEdges } = buildAdjacency(nodes.length, ctx.edges);
  auditGraphTopology(nodes, ctx.edges, outEdges, inEdges, audit);

  return {
    projectName,
    projectDirName: fallbackName,
    appId,
    nodes,
    edges: ctx.edges,
    outEdges,
    inEdges,
    byId,
    audit,
  };
}
