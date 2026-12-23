import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "./frontmatter.js";
import {
  type FsAuditContext,
  inferProjectPlatformFromName,
  type MapOsFamily,
  normalizeMapOsFamily,
  ProjectGraph,
} from "./graph.js";
import { IMAGE_EXTS, type ParsedDoc, parseMarkdownDoc } from "./parser.js";

const DEFAULT_MAX_PROJECTS = 16;
const DEFAULT_MAX_FILES = 2048;
const DEFAULT_MAX_INDEX_META = 64;
const READ_CONCURRENCY = 16;

interface FileStatSignature {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
}

interface CachedFile extends FileStatSignature {
  doc: ParsedDoc;
}

interface CachedIndexMeta extends FileStatSignature {
  appId: string | null;
}

interface CachedProject {
  files: Map<string, CachedFile>;
}

export interface MapCacheOptions {
  maxProjects?: number;
  maxFiles?: number;
  maxIndexMeta?: number;
}

export interface MapProjectSummary {
  project: string;
  project_dir: string;
  app_id?: string;
}

export type MapOverviewLoad =
  | { kind: "graph"; graph: ProjectGraph }
  | { kind: "uninitialized"; workspaceRoot: string }
  | { kind: "multiple"; workspaceRoot: string; projects: MapProjectSummary[] };

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function statsMatch(a: FileStatSignature, b: FileStatSignature): boolean {
  return a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size && a.ino === b.ino;
}

function toSignature(st: {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
}): FileStatSignature {
  return {
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    size: st.size,
    ino: st.ino,
  };
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

async function isRegularFile(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isFile();
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

function normalizeRelPosix(baseDir: string, fullPath: string): string {
  return path.relative(baseDir, fullPath).split(path.sep).join("/").normalize("NFC");
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  const runWorker = async (): Promise<void> => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const item = items[idx];
      if (item === undefined) continue;
      results[idx] = await worker(item, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function decodeFileUri(uri: string): Promise<string | null> {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    if (parsed.hostname !== "" && parsed.hostname.toLowerCase() !== "localhost") {
      return null;
    }
    const decoded = fileURLToPath(parsed);
    return (await stat(decoded)).isDirectory() ? decoded : null;
  } catch {
    return null;
  }
}

export async function resolveWorkspaceRoot(
  explicit?: string | null,
  active?: string | null,
  clientRoot?: string | null,
): Promise<string> {
  const raw = explicit || active || clientRoot;
  if (!raw) {
    throw new Error(
      "workspaceRoot is required when no active TEA session exists and the client provides no single workspace root. Pass workspaceRoot (the absolute path of your current working directory) or call preflight first.",
    );
  }
  try {
    if (!(await stat(raw)).isDirectory()) {
      throw new Error(`workspaceRoot does not exist or is not a directory: ${raw}`);
    }
    return await realpath(raw);
  } catch (err) {
    if (err instanceof Error && err.message.includes("workspaceRoot does not exist")) {
      throw err;
    }
    throw new Error(`workspaceRoot does not exist or is not a directory: ${raw}`);
  }
}

async function listProjectCandidates(projectsDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(projectsDir);
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const candidates: string[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const p = path.join(projectsDir, name);
    try {
      const lst = await lstat(p);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      candidates.push(p);
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
  }
  return candidates.sort();
}

function inferProjectPlatform(projectDir: string): MapOsFamily | null {
  return inferProjectPlatformFromName(path.basename(projectDir), true);
}

function narrowByPlatform(matches: readonly string[], activePlatform?: string | null): string[] {
  const plat = normalizeMapOsFamily(activePlatform);
  if (!plat || matches.length === 0) return [...matches];
  const compatible = matches.filter((dir) => {
    const projPlat = inferProjectPlatform(dir);
    return projPlat === null || projPlat === plat;
  });
  if (compatible.length <= 1) return compatible;
  const exact = compatible.filter((dir) => inferProjectPlatform(dir) === plat);
  return exact.length > 0 ? exact : compatible;
}

function requireCompatibleProject(dir: string, activePlatform?: string | null): string {
  if (!narrowByPlatform([dir], activePlatform).length) {
    throw new Error(
      `Project ${path.basename(dir)} does not match the active platform ${activePlatform}. Pass its directory name to select it explicitly.`,
    );
  }
  return dir;
}

async function verifyInsideWorkspace(workspaceRoot: string, projectDir: string): Promise<string> {
  const canonical = await realpath(projectDir);
  if (canonical !== workspaceRoot && !canonical.startsWith(`${workspaceRoot}${path.sep}`)) {
    throw new Error(
      `project path escapes workspaceRoot: ${canonical} is outside ${workspaceRoot}.`,
    );
  }
  return canonical;
}

function matchesCurrentForeground(appId: string, currentForeground: string): boolean {
  const fg = currentForeground.trim();
  if (!fg) return false;
  // Compare exact package/bundle ID segment before "/" so `com.acme.app` never matches `com.acme.app.pro`.
  const appPrefix = fg.split("/")[0] ?? fg;
  return appPrefix.normalize("NFC") === appId.normalize("NFC");
}

const ALLOWED_PROJECT_TOP_FILES = new Set(["index.md"]);
const ALLOWED_PROJECT_TOP_DIRS = new Set(["pages", "features", "domain", "screenshots", "notes"]);
const MAX_UNEXPECTED_WARNINGS = 8;

function appendCappedWarnings(
  target: string[],
  items: readonly string[],
  overflowPrefix: string,
  overflowLabel: string,
): void {
  for (const item of items.slice(0, MAX_UNEXPECTED_WARNINGS)) {
    target.push(item);
  }
  const extra = items.length - MAX_UNEXPECTED_WARNINGS;
  if (extra > 0) {
    target.push(
      `${overflowPrefix} ... (+${extra} more ${overflowLabel}; inspect and archive in the proper location or remove)`,
    );
  }
}

async function auditPagesSubdir(
  dir: string,
  dirRelStr: string,
  hasContent: boolean,
  structureErrors: string[],
  structureWarnings: string[],
): Promise<void> {
  const dirName = path.basename(dir);
  const siblingMdRel = `${dirRelStr}.md`;
  const hasSiblingMd = await isRegularFile(path.join(path.dirname(dir), `${dirName}.md`));
  const isSubpages = dirName === "subPages";

  if (!hasSiblingMd) {
    if (hasContent) {
      structureErrors.push(
        isSubpages
          ? `${dirRelStr}/ is missing sibling parent file ${siblingMdRel} (legacy subPages/ is deprecated; move child pages into the parent directory and remove subPages/)`
          : `${dirRelStr}/ non-empty subdirectory is missing sibling parent file ${siblingMdRel}`,
      );
    } else if (isSubpages) {
      structureWarnings.push(
        `${dirRelStr}/ is an empty directory (legacy subPages/ is deprecated; remove it)`,
      );
    } else {
      structureWarnings.push(
        `${dirRelStr}/ is an empty subdirectory (and missing sibling parent file ${siblingMdRel}); remove it or add the parent page`,
      );
    }
  } else if (!hasContent) {
    structureWarnings.push(
      `${dirRelStr}/ is an empty subdirectory; remove it if no child pages exist`,
    );
  }
}

export async function scanProjectTree(projectDir: string): Promise<{
  mdFiles: string[];
  fsCtx: FsAuditContext;
}> {
  const mdFiles: string[] = [];
  const existingImages = new Set<string>();
  const structureErrors: string[] = [];
  const structureWarnings: string[] = [];
  const projUnexpected: string[] = [];
  const nonMdUnexpected: string[] = [];
  const shotsUnexpected: string[] = [];

  const stack: string[] = [projectDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) break;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }

    const childDirs: string[] = [];
    const childMds: string[] = [];
    let hasNonHiddenFiles = false;
    const isRoot = dir === projectDir;
    const dirRelStr = isRoot ? "" : normalizeRelPosix(projectDir, dir);
    const topDir = isRoot ? "" : (dirRelStr.split("/")[0] ?? "");

    for (const name of names) {
      if (name.startsWith(".")) continue;
      const p = path.join(dir, name);
      let lst: Awaited<ReturnType<typeof lstat>>;
      try {
        lst = await lstat(p);
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }
      const normName = name.normalize("NFC");
      if (isRoot && normName === "notes") {
        structureErrors.push(
          "notes/ deprecated notes/ directory; migrate domain terms to domain/glossary.md, cross-page rules/guardrails to domain/rules.md, single-page interaction contracts to `## Interaction Constraints` in pages/ or features/ (or app-wide UI contracts to `## Global Interaction Constraints` in index.md), then delete notes/",
        );
      }
      if (lst.isSymbolicLink()) continue;

      const rel = normalizeRelPosix(projectDir, p);
      if (lst.isDirectory()) {
        if (isRoot && !ALLOWED_PROJECT_TOP_DIRS.has(normName)) {
          projUnexpected.push(
            `${normName}/ unexpected directory in project archive (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
          );
          continue;
        }
        if (topDir === "screenshots") {
          shotsUnexpected.push(
            `${rel}/ unexpected subdirectory in screenshots/ (suspected misplaced directory; inspect and move screenshots to screenshots/ or remove)`,
          );
        }
        childDirs.push(p);
      } else if (lst.isFile()) {
        hasNonHiddenFiles = true;
        const lower = name.toLowerCase();
        if (isRoot) {
          if (ALLOWED_PROJECT_TOP_FILES.has(normName)) {
            childMds.push(p);
            mdFiles.push(p);
          } else {
            projUnexpected.push(
              `${normName} unexpected file in project archive (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
            );
          }
          continue;
        }
        if (topDir === "screenshots") {
          if (IMAGE_EXTS.some((ext) => lower.endsWith(ext))) {
            existingImages.add(rel);
          } else {
            shotsUnexpected.push(
              `${rel} unexpected non-image file in screenshots/ (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
            );
          }
          continue;
        }
        if (lower.endsWith(".md")) {
          childMds.push(p);
          mdFiles.push(p);
        } else if (topDir === "pages" || topDir === "features" || topDir === "domain") {
          nonMdUnexpected.push(
            `${rel} unexpected non-markdown file in ${topDir}/ (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
          );
        }
      }
    }

    if (!isRoot) {
      if (dirRelStr.startsWith("pages/")) {
        const hasContent = childMds.length > 0 || childDirs.length > 0 || hasNonHiddenFiles;
        await auditPagesSubdir(dir, dirRelStr, hasContent, structureErrors, structureWarnings);
      } else if (dirRelStr === "features") {
        for (const sub of childDirs) {
          structureErrors.push(
            `features/${path.basename(sub).normalize("NFC")}/ nested subdirectories are not allowed under features/ (features/ must be flat)`,
          );
        }
      } else if (dirRelStr === "domain") {
        for (const sub of childDirs) {
          structureErrors.push(
            `domain/${path.basename(sub).normalize("NFC")}/ nested subdirectories are not allowed under domain/ (domain/ must be flat)`,
          );
        }
      }
    }

    stack.push(...childDirs);
  }

  const projectName = path.basename(projectDir).normalize("NFC");
  appendCappedWarnings(
    structureWarnings,
    projUnexpected,
    projectName,
    "unexpected top-level entries in project archive",
  );
  appendCappedWarnings(
    structureWarnings,
    nonMdUnexpected,
    projectName,
    "unexpected non-markdown files",
  );
  appendCappedWarnings(
    structureWarnings,
    shotsUnexpected,
    "screenshots/",
    "unexpected entries in screenshots/",
  );

  mdFiles.sort();
  return {
    mdFiles,
    fsCtx: {
      structureErrors,
      structureWarnings,
      existingImages,
    },
  };
}

export class MapCache {
  private readonly maxProjects: number;
  private readonly maxFiles: number;
  private readonly maxIndexMeta: number;
  private readonly projects = new Map<string, CachedProject>();
  private readonly indexMeta = new Map<string, CachedIndexMeta>();

  constructor(options: MapCacheOptions = {}) {
    this.maxProjects = Math.max(1, options.maxProjects ?? DEFAULT_MAX_PROJECTS);
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    this.maxIndexMeta = Math.max(1, options.maxIndexMeta ?? DEFAULT_MAX_INDEX_META);
  }

  clear(): void {
    this.projects.clear();
    this.indexMeta.clear();
  }

  private getOrCreateProject(projectDir: string): CachedProject {
    const existing = this.projects.get(projectDir);
    if (existing) {
      touchLru(this.projects, projectDir, existing, this.maxProjects);
      return existing;
    }
    const created: CachedProject = { files: new Map() };
    touchLru(this.projects, projectDir, created, this.maxProjects);
    return created;
  }

  private evictDeletedUnder(projectsDir: string, activeDirs: ReadonlySet<string>): void {
    const prefix = `${projectsDir}${path.sep}`;
    for (const key of this.projects.keys()) {
      if (key.startsWith(prefix) && !activeDirs.has(key)) {
        this.projects.delete(key);
      }
    }
    for (const key of this.indexMeta.keys()) {
      if (key.startsWith(prefix) && !activeDirs.has(key)) {
        this.indexMeta.delete(key);
      }
    }
  }

  private enforceTotalFileBudget(currentProjectDir: string): void {
    let total = 0;
    for (const proj of this.projects.values()) {
      total += proj.files.size;
    }
    if (total <= this.maxFiles) return;

    // First evict oldest projects other than the active one being loaded.
    for (const [projDir, proj] of this.projects.entries()) {
      if (total <= this.maxFiles) return;
      if (projDir === currentProjectDir) continue;
      total -= proj.files.size;
      this.projects.delete(projDir);
    }

    // If the single active project itself exceeds maxFiles, drop its oldest cached entries.
    const current = this.projects.get(currentProjectDir);
    if (!current) return;
    while (total > this.maxFiles && current.files.size > 0) {
      const oldest = current.files.keys().next();
      if (oldest.done) break;
      current.files.delete(oldest.value);
      total -= 1;
    }
  }

  private async readIndexAppId(projectDir: string): Promise<string | null> {
    const indexPath = path.join(projectDir, "index.md");
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(indexPath, { bigint: true });
    } catch (err) {
      if (isEnoent(err)) {
        this.indexMeta.delete(projectDir);
        return null;
      }
      return null;
    }
    const sig = toSignature(st);
    const cached = this.indexMeta.get(projectDir);
    if (cached && statsMatch(cached, sig)) {
      touchLru(this.indexMeta, projectDir, cached, this.maxIndexMeta);
      return cached.appId;
    }

    let raw: string;
    try {
      raw = await readFile(indexPath, "utf8");
    } catch (err) {
      if (isEnoent(err)) {
        this.indexMeta.delete(projectDir);
        return null;
      }
      return null;
    }
    const text = raw.startsWith("\ufeff") ? raw.slice(1) : raw;
    const { frontmatter } = parseFrontmatter(text.split("\n"), "index.md");
    touchLru(this.indexMeta, projectDir, { ...sig, appId: frontmatter.appId }, this.maxIndexMeta);
    return frontmatter.appId;
  }

  private async resolveCandidateList(projectsDir: string): Promise<string[]> {
    const candidates = await listProjectCandidates(projectsDir);
    const canonicalSet = new Set<string>();
    for (const dir of candidates) {
      try {
        canonicalSet.add(await realpath(dir));
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }
    }
    this.evictDeletedUnder(projectsDir, canonicalSet);
    return candidates;
  }

  private async matchProjectByCurrentPage(
    candidates: readonly string[],
    currentPageId?: string | null,
    activePlatform?: string | null,
  ): Promise<string | null> {
    if (!currentPageId) return null;
    const byApp: string[] = [];
    for (const dir of candidates) {
      const appId = await this.readIndexAppId(dir);
      if (appId && matchesCurrentForeground(appId, currentPageId)) {
        byApp.push(dir);
      }
    }
    const narrowed = narrowByPlatform(byApp, activePlatform);
    return narrowed.length === 1 ? (narrowed[0] ?? null) : null;
  }

  private async summarizeProjects(
    workspaceRoot: string,
    candidates: readonly string[],
  ): Promise<MapProjectSummary[]> {
    const summaries: MapProjectSummary[] = [];
    for (const dir of candidates) {
      const canonical = await verifyInsideWorkspace(workspaceRoot, dir);
      const name = path.basename(canonical).normalize("NFC");
      const appId = await this.readIndexAppId(canonical);
      summaries.push({
        project: name,
        project_dir: `projects/${name}`,
        ...(appId ? { app_id: appId } : {}),
      });
    }
    return summaries;
  }

  private async resolveProjectDir(
    workspaceRoot: string,
    projectArg?: string | null,
    currentPageId?: string | null,
    activePlatform?: string | null,
  ): Promise<string> {
    const projectsDir = path.join(workspaceRoot, "projects");
    if (!(await isDirectory(projectsDir))) {
      throw new Error(`projects/ directory does not exist under workspace ${workspaceRoot}.`);
    }

    const candidates = await this.resolveCandidateList(projectsDir);
    const trimmedProj = projectArg?.trim().normalize("NFC") || null;

    if (trimmedProj) {
      for (const dir of candidates) {
        if (path.basename(dir).normalize("NFC") === trimmedProj) {
          return verifyInsideWorkspace(workspaceRoot, dir);
        }
      }
      const appMatches: string[] = [];
      for (const dir of candidates) {
        const appId = await this.readIndexAppId(dir);
        if (appId?.normalize("NFC") === trimmedProj) {
          appMatches.push(dir);
        }
      }
      if (appMatches.length === 1 && appMatches[0])
        requireCompatibleProject(appMatches[0], activePlatform);
      const narrowed = narrowByPlatform(appMatches, activePlatform);
      if (narrowed.length === 1 && narrowed[0] !== undefined) {
        return verifyInsideWorkspace(workspaceRoot, narrowed[0]);
      }
      if (narrowed.length > 1) {
        const matchedNames = narrowed.map((d) => path.basename(d).normalize("NFC")).join(", ");
        throw new Error(
          `app_id \`${trimmedProj}\` matched multiple projects (${matchedNames}); pass the full project directory name to disambiguate.`,
        );
      }
      const available = candidates.map((d) => path.basename(d).normalize("NFC")).join(", ");
      throw new Error(
        `project \`${trimmedProj}\` not found; available projects under ${workspaceRoot}/projects/: ${available}`,
      );
    }

    const matched = await this.matchProjectByCurrentPage(candidates, currentPageId, activePlatform);
    if (matched) {
      return verifyInsideWorkspace(workspaceRoot, matched);
    }

    if (candidates.length === 1 && candidates[0] !== undefined) {
      return verifyInsideWorkspace(
        workspaceRoot,
        requireCompatibleProject(candidates[0], activePlatform),
      );
    }
    if (candidates.length === 0) {
      throw new Error(`no project directories found under ${workspaceRoot}/projects/.`);
    }
    const available = candidates.map((d) => path.basename(d).normalize("NFC")).join(", ");
    throw new Error(`pass the project parameter to disambiguate; available projects: ${available}`);
  }

  async loadOverview(
    workspaceRootArg?: string | null,
    projectArg?: string | null,
    activeWorkspace?: string | null,
    clientRoot?: string | null,
    currentPageId?: string | null,
    activePlatform?: string | null,
  ): Promise<MapOverviewLoad> {
    const workspaceRoot = await resolveWorkspaceRoot(workspaceRootArg, activeWorkspace, clientRoot);
    if (!projectArg?.trim()) {
      const projectsDir = path.join(workspaceRoot, "projects");
      if (!(await isDirectory(projectsDir))) {
        return { kind: "uninitialized", workspaceRoot };
      }
      const candidates = await this.resolveCandidateList(projectsDir);
      if (candidates.length === 0) {
        return { kind: "uninitialized", workspaceRoot };
      }
      if (candidates.length === 1 && candidates[0] !== undefined) {
        return {
          kind: "graph",
          graph: await this.loadProjectDir(
            await verifyInsideWorkspace(
              workspaceRoot,
              requireCompatibleProject(candidates[0], activePlatform),
            ),
          ),
        };
      }
      const matched = await this.matchProjectByCurrentPage(
        candidates,
        currentPageId,
        activePlatform,
      );
      if (!matched) {
        return {
          kind: "multiple",
          workspaceRoot,
          projects: await this.summarizeProjects(workspaceRoot, candidates),
        };
      }
      return {
        kind: "graph",
        graph: await this.loadProjectDir(await verifyInsideWorkspace(workspaceRoot, matched)),
      };
    }
    const projectDir = await this.resolveProjectDir(
      workspaceRoot,
      projectArg,
      currentPageId,
      activePlatform,
    );
    return { kind: "graph", graph: await this.loadProjectDir(projectDir) };
  }

  async loadProject(
    workspaceRootArg?: string | null,
    projectArg?: string | null,
    activeWorkspace?: string | null,
    clientRoot?: string | null,
    currentPageId?: string | null,
    activePlatform?: string | null,
  ): Promise<ProjectGraph> {
    const workspaceRoot = await resolveWorkspaceRoot(workspaceRootArg, activeWorkspace, clientRoot);
    const projectDir = await this.resolveProjectDir(
      workspaceRoot,
      projectArg,
      currentPageId,
      activePlatform,
    );
    return this.loadProjectDir(projectDir);
  }

  async loadProjectDir(rawProjectDir: string): Promise<ProjectGraph> {
    const projectDir = await realpath(rawProjectDir);
    const fallbackName = (path.basename(projectDir) || "project").normalize("NFC");
    const { mdFiles, fsCtx } = await scanProjectTree(projectDir);
    const activeSet = new Set(mdFiles);
    const project = this.getOrCreateProject(projectDir);

    for (const key of project.files.keys()) {
      if (!activeSet.has(key)) {
        project.files.delete(key);
      }
    }

    const loadedDocs = await mapWithConcurrency(mdFiles, READ_CONCURRENCY, async (absPath) => {
      let st: Awaited<ReturnType<typeof stat>>;
      try {
        st = await stat(absPath, { bigint: true });
      } catch (err) {
        if (isEnoent(err)) {
          project.files.delete(absPath);
          return null;
        }
        throw err;
      }
      const sig = toSignature(st);
      const cached = project.files.get(absPath);
      if (cached && statsMatch(cached, sig)) {
        project.files.delete(absPath);
        project.files.set(absPath, cached);
        if (cached.doc.relPath === "index.md") {
          touchLru(
            this.indexMeta,
            projectDir,
            { ...sig, appId: cached.doc.frontmatter.appId },
            this.maxIndexMeta,
          );
        }
        return cached.doc;
      }

      let content: string;
      try {
        content = await readFile(absPath, "utf8");
      } catch (err) {
        if (isEnoent(err)) {
          project.files.delete(absPath);
          return null;
        }
        throw err;
      }
      const relPath = normalizeRelPosix(projectDir, absPath);
      const doc = parseMarkdownDoc(relPath, content);
      project.files.delete(absPath);
      project.files.set(absPath, { ...sig, doc });
      if (relPath === "index.md") {
        touchLru(
          this.indexMeta,
          projectDir,
          { ...sig, appId: doc.frontmatter.appId },
          this.maxIndexMeta,
        );
      }
      return doc;
    });

    this.enforceTotalFileBudget(projectDir);
    const docs = loadedDocs.filter((doc): doc is ParsedDoc => doc !== null);
    return ProjectGraph.build(fallbackName, docs, fsCtx);
  }
}
