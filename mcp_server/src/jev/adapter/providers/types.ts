import type {
  ImageLike,
  JsonValue,
  JevProvider,
  SystemOneRequest,
  SystemOneResponse,
} from "../types.js";

export interface PreparedSystemOneRequest extends SystemOneRequest {
  state: JsonValue;
  images: ImageLike[];
}

export interface ProviderAdapter {
  readonly name: JevProvider;
  systemOne(request: PreparedSystemOneRequest): Promise<SystemOneResponse>;
}
