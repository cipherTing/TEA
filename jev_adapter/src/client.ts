import { fitDataUrls } from "./assets.js";
import { resolveAdapterConfig, type CreateJevConfigInput, type JevAdapterConfig } from "./config.js";
import { createProviderAdapter } from "./providers/index.js";
import type { PreparedSystemOneRequest, ProviderAdapter } from "./providers/types.js";
import {
  type SystemOneRequest,
  type SystemOneResponse,
  validateRequest,
  validateResponseFor,
} from "./types.js";

export class JevClient {
  readonly config: JevAdapterConfig;
  private readonly adapter: ProviderAdapter;

  constructor(input: CreateJevConfigInput, adapter?: ProviderAdapter) {
    this.config = resolveAdapterConfig(input);
    this.adapter = adapter ?? createProviderAdapter(this.config);
  }

  async systemOne(request: SystemOneRequest): Promise<SystemOneResponse> {
    validateRequest(request);
    const preparedImages = request.images
      ? await Promise.all(request.images.map((img) => img.prepared()))
      : [];
    const preparedState = await fitDataUrls(request.state);
    const prepared: PreparedSystemOneRequest = {
      ...request,
      state: preparedState,
      images: preparedImages,
    };
    const response = await this.adapter.systemOne(prepared);
    validateResponseFor(prepared, response);
    return response;
  }
}
