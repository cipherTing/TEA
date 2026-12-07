import type { JevAdapterConfig } from "../config.js";
import { JevOfficialProvider } from "./jev.js";
import { OpenRouterProvider } from "./openrouter.js";
import type { ProviderAdapter } from "./types.js";

export { JevOfficialProvider } from "./jev.js";
export { OpenRouterProvider } from "./openrouter.js";
export type { PreparedSystemOneRequest, ProviderAdapter } from "./types.js";

export function createProviderAdapter(config: JevAdapterConfig): ProviderAdapter {
  switch (config.provider) {
    case "typesafe":
      return new JevOfficialProvider(config);
    case "openrouter":
      return new OpenRouterProvider(config);
  }
}
