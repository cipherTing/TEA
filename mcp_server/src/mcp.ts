import { readFileSync } from "node:fs";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { SERVER_INSTRUCTIONS } from "./guidance.js";
import { decodeFileUri } from "./map/index.js";
import { TeaServer } from "./server.js";
import { registerTeaTools } from "./tools.js";

const PACKAGE_META = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name?: string; version?: string };

export const SERVER_INFO = {
  name: PACKAGE_META.name?.trim() || "tea-mcp",
  version: PACKAGE_META.version?.trim() || "0.0.0",
  title: "TEA Mobile UI Testing Server",
} as const;

/**
 * Legacy (2025-era) roots fallback for `tea.map.*` workspace discovery
 * scoped exclusively to `tea_run_code`. Modern 2026-07-28 requests carry
 * `ctx.mcpReq.envelope` and short-circuit immediately across both stdio and
 * HTTP transports, while explicit `workspace_root` / `workspaceRoot` tool
 * parameters remain the primary contract across all protocol eras.
 *
 * Returns `true` when roots probing reached a definitive result (either the
 * client lacks `roots` capability or `roots/list` succeeded), and `false` on
 * transient failure/abort so later calls may retry.
 */
async function refreshClientRoot(
  mcpServer: McpServer,
  tea: TeaServer,
  ctx: ServerContext,
): Promise<boolean> {
  if (ctx.mcpReq.envelope) return true;
  try {
    const caps = mcpServer.server.getClientCapabilities();
    if (!caps?.roots) return true;
    const res = await ctx.mcpReq.send(
      { method: "roots/list" },
      { timeout: 2000, signal: ctx.mcpReq.signal },
    );
    const decoded = await Promise.all(res.roots.map((r) => decodeFileUri(r.uri)));
    const dirs = decoded.filter((p): p is string => p !== null);
    if (dirs.length === 1 && dirs[0] !== undefined) {
      tea.clientRoot = dirs[0];
    }
    return true;
  } catch {
    // Transient timeout, abort, or unsupported roots/list; allow retry on a future call.
    return false;
  }
}

function reportServerError(server: McpServer, err: unknown): void {
  const normalized = err instanceof Error ? err : new Error(String(err));
  if (server.server.onerror) {
    server.server.onerror(normalized);
  } else {
    process.stderr.write(`${normalized.message}\n`);
  }
}

/** Creates an official MCP SDK v2 `McpServer` wired to TEA's 4 tools, cancellation signals, and close hooks. */
export function createTeaMcpServer(tea: TeaServer = new TeaServer()): {
  server: McpServer;
  tea: TeaServer;
} {
  const server = new McpServer(SERVER_INFO, {
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    cacheHints: {
      "tools/list": { ttlMs: 300_000, cacheScope: "public" },
      "server/discover": { ttlMs: 300_000, cacheScope: "public" },
    },
    instructions: SERVER_INSTRUCTIONS,
  });

  let rootsResolved = false;
  let inflightRootsProbe: Promise<void> | null = null;

  registerTeaTools(server, tea, async (ctx) => {
    if (ctx.mcpReq.envelope) return;
    if (rootsResolved || tea.clientRoot || tea.sessions.getActive() || ctx.mcpReq.signal.aborted) {
      return;
    }
    if (inflightRootsProbe) {
      await inflightRootsProbe;
      return;
    }
    const probe = refreshClientRoot(server, tea, ctx)
      .then((definitive) => {
        if (definitive) {
          rootsResolved = true;
        }
      })
      .finally(() => {
        if (inflightRootsProbe === probe) {
          inflightRootsProbe = null;
        }
      });
    inflightRootsProbe = probe;
    await probe;
  });

  server.server.onclose = () => {
    void tea.dispose().catch((err: unknown) => {
      reportServerError(server, err);
    });
  };

  return { server, tea };
}
