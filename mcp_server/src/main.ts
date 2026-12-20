#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createTeaMcpServer } from "./mcp.js";

const reportedErrors = new WeakSet<Error>();
const reportError = (err: Error): void => {
  if (reportedErrors.has(err)) return;
  reportedErrors.add(err);
  process.stderr.write(`${err.message}\n`);
};

const handle = serveStdio(
  () => {
    const { server } = createTeaMcpServer();
    server.server.onerror = reportError;
    return server;
  },
  { onerror: reportError },
);

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  void handle.close().catch((err: unknown) => {
    reportError(err instanceof Error ? err : new Error(String(err)));
  });
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
