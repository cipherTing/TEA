import { Client, InMemoryTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { createTeaMcpServer } from "../../src/mcp.js";
import type {
  LandingParams,
  PreflightParams,
  TeaGetApiReferenceParams,
  TeaRunCodeParams,
} from "../../src/params.js";
import type { ToolCallResult } from "../../src/reply.js";
import type { TeaServer } from "../../src/server.js";
import {
  executeGetApiReference,
  executeLanding,
  executePreflight,
  executeReset,
  executeRunCode,
} from "../../src/tools.js";

export type DirectToolHandler = (rawArgs?: unknown, signal?: AbortSignal) => Promise<ToolCallResult>;

/**
 * Direct typed executors for unit tests that inject an `AbortSignal` directly
 * to inspect server-side tool results without an MCP client transport.
 */
export function createDirectToolHandlers(server: TeaServer): Map<string, DirectToolHandler> {
  return new Map<string, DirectToolHandler>([
    [
      "preflight",
      (args, signal) => executePreflight(server, args as PreflightParams, signal),
    ],
    [
      "landing",
      (args, signal) => executeLanding(server, args as LandingParams, signal),
    ],
    [
      "tea_get_api_reference",
      (args, signal) =>
        executeGetApiReference(server, (args ?? {}) as TeaGetApiReferenceParams, signal),
    ],
    [
      "tea_run_code",
      (args, signal) => executeRunCode(server, args as TeaRunCodeParams, signal),
    ],
    ["tea_reset", (_args, signal) => executeReset(server, signal)],
  ]);
}

/**
 * Connects an official MCP SDK v2 `Client` to `createTeaMcpServer(tea)` over a
 * linked `InMemoryTransport` pair for full protocol-level integration tests.
 */
export async function connectInMemoryMcpClient(
  tea: TeaServer,
  options?: {
    clientOptions?: ClientOptions;
    configureClient?: (client: Client) => void;
  },
) {
  const { server } = createTeaMcpServer(tea);
  const client = new Client(
    { name: "tea-v2-test-client", version: "1.0.0" },
    options?.clientOptions,
  );
  options?.configureClient?.(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    server,
    tea,
    async close(): Promise<void> {
      await Promise.allSettled([client.close(), server.close(), tea.dispose()]);
    },
  };
}
