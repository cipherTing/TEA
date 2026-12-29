import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_INSTRUCTIONS } from "./guidance.js";
import { PACKAGE_INFO } from "./package-info.js";
import { TeaServer } from "./server.js";
import { registerTeaTools } from "./tools.js";

export const SERVER_INFO = {
  ...PACKAGE_INFO,
  title: "TEA Mobile UI Testing Server",
} as const;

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

  registerTeaTools(server, tea);

  server.server.onclose = () => {
    void tea.dispose().catch((err: unknown) => {
      reportServerError(server, err);
    });
  };

  return { server, tea };
}
