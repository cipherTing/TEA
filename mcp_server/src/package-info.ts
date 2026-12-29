import { readFileSync } from "node:fs";

const meta = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(meta.version)) {
  throw new Error("Expected an exact tea-mcp version in package.json.");
}

export const PACKAGE_INFO = { name: meta.name, version: meta.version } as const;
