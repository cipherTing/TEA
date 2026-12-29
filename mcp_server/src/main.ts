#!/usr/bin/env node
if (process.argv[2] === "setup") {
  try {
    const { runSetupCli } = await import("./cli-setup.js");
    await runSetupCli(process.argv.slice(3));
  } catch (err) {
    process.stderr.write(
      `[tea-mcp setup] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  }
} else {
  const [{ serveStdio }, { createTeaMcpServer }] = await Promise.all([
    import("@modelcontextprotocol/server/stdio"),
    import("./mcp.js"),
  ]);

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
}
