/** @type {import("dependency-cruiser").IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Zero circular dependencies across mcp_server/src.",
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: "no-orphans",
      severity: "error",
      comment: "Zero unreachable source modules (excluding standalone entrypoints and declarations).",
      from: {
        orphan: true,
        pathNot: [
          "(^|/)\\.[^/]+\\.(js|cjs|mjs|ts|json)$",
          "\\.d\\.(c|m)?ts$",
          "^mcp_server/src/(main|repl/worker-entry)\\.ts$",
        ],
      },
      to: {},
    },
    {
      name: "foundation-no-upper-layers",
      severity: "error",
      comment: "Foundation modules must not depend on upper or peer subsystems.",
      from: {
        path: "^mcp_server/src/(errors|app-info|abort|text)\\.ts$",
      },
      to: {
        path: "^mcp_server/src/(server\\.ts|session(\\.ts|/)|kernel(\\.ts|/)|repl/|device/|map/|jev/|tools\\.ts|mcp\\.ts)",
      },
    },
    {
      name: "device-no-upper-layers",
      severity: "error",
      comment: "Device layer must not depend on reply.ts or upper orchestration layers.",
      from: {
        path: "^mcp_server/src/device/",
      },
      to: {
        path: "^mcp_server/src/(reply\\.ts|server\\.ts|session(\\.ts|/)|kernel(\\.ts|/)|repl/|map/|jev/|tools\\.ts|mcp\\.ts)",
      },
    },
    {
      name: "jev-no-device-or-upper-layers",
      severity: "error",
      comment: "Jev vision layer must not depend on device drivers or upper layers.",
      from: {
        path: "^mcp_server/src/jev/",
      },
      to: {
        path: "^mcp_server/src/(device/|server\\.ts|session(\\.ts|/)|kernel(\\.ts|/)|repl/|map/)",
      },
    },
    {
      name: "map-no-device-jev-or-upper-layers",
      severity: "error",
      comment: "App Map layer must not depend on device, jev, or upper orchestration layers.",
      from: {
        path: "^mcp_server/src/map/",
      },
      to: {
        path: "^mcp_server/src/(device/|server\\.ts|session(\\.ts|/)|kernel(\\.ts|/)|repl/|jev/)",
      },
    },
    {
      name: "mcp-map-barrel-only",
      severity: "error",
      comment: "mcp.ts must import App Map APIs from map/index.ts instead of map/cache.ts directly.",
      from: {
        path: "^mcp_server/src/mcp\\.ts$",
      },
      to: {
        path: "^mcp_server/src/map/cache\\.ts$",
      },
    },
    {
      name: "lazy-boot-no-static-heavy-imports",
      severity: "error",
      comment:
        "Heavy optional dependencies must use type-only or dynamic imports so cold MCP boot stays lean.",
      from: {
        path: "^mcp_server/src/",
      },
      to: {
        path: "node_modules/(@openrouter/sdk|@typesafe-ai/sdk|sharp|typescript)(/|$)",
        dependencyTypesNot: ["type-only", "type-import", "dynamic-import"],
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "mcp_server/tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
