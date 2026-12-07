import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { isPlainObject, JevError } from "./error.js";
import type { ImageLike, JsonValue } from "./types.js";

export type ImageFormat = "png" | "jpeg" | "unknown";

export const MIN_IMAGE_SIDE = 280;
export const MAX_IMAGE_SIDE = 1568;
export const MAX_IMAGE_PIXELS = 2_458_624;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const RESAMPLE_JPEG_QUALITY = 90;

export function detectImageFormat(bytes: Uint8Array): ImageFormat {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  return "unknown";
}

export function formatContentType(format: ImageFormat): string {
  switch (format) {
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "unknown":
      return "application/octet-stream";
  }
}

export function formatApiName(format: ImageFormat): "png" | "jpg" | undefined {
  switch (format) {
    case "png":
      return "png";
    case "jpeg":
      return "jpg";
    case "unknown":
      return undefined;
  }
}

export function fitScale(width: number, height: number): number {
  const bySide = MAX_IMAGE_SIDE / Math.max(width, height);
  const byArea = Math.sqrt(MAX_IMAGE_PIXELS / (width * height));
  return Math.min(bySide, byArea, 1.0);
}

function decodeBase64Strict(text: string): Uint8Array {
  const cleaned = text.replace(/\s+/g, "");
  if (cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw JevError.config("image is not valid base64");
  }
  const buf = Buffer.from(cleaned, "base64");
  return new Uint8Array(buf);
}

export class ImageAsset implements ImageLike {
  readonly reference: string;
  readonly data: Uint8Array;
  readonly format: ImageFormat;

  private constructor(reference: string, data: Uint8Array, format: ImageFormat) {
    this.reference = reference;
    this.data = data;
    this.format = format;
  }

  static fromBytes(data: Uint8Array): ImageAsset {
    return new ImageAsset(randomUUID(), data, detectImageFormat(data));
  }

  static async fromPath(filePath: string): Promise<ImageAsset> {
    try {
      const data = await readFile(filePath);
      return ImageAsset.fromBytes(new Uint8Array(data));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw JevError.io(`cannot read ${filePath}: ${msg}`);
    }
  }

  static fromBase64(text: string): ImageAsset {
    return ImageAsset.fromBytes(decodeBase64Strict(text));
  }

  withReference(reference: string): ImageAsset {
    return new ImageAsset(reference, this.data, this.format);
  }

  toBase64(): string {
    return Buffer.from(this.data).toString("base64");
  }

  toDataUrl(): string {
    return `data:${formatContentType(this.format)};base64,${this.toBase64()}`;
  }

  /**
   * Fit the image inside API limits cleanly in one pass without modifying in-range bytes.
   */
  async prepared(): Promise<ImageAsset> {
    if (this.data.byteLength > MAX_IMAGE_BYTES) {
      throw JevError.config(
        `image is ${this.data.byteLength} bytes; the API limit is ${MAX_IMAGE_BYTES} bytes`,
      );
    }
    let width: number | undefined;
    let height: number | undefined;
    try {
      const meta = await sharp(this.data).metadata();
      width = meta.width;
      height = meta.height;
    } catch {
      return this;
    }
    if (!width || !height) {
      return this;
    }
    if (width < MIN_IMAGE_SIDE || height < MIN_IMAGE_SIDE) {
      throw JevError.config(
        `image is ${width}x${height}; the API requires at least ${MIN_IMAGE_SIDE} pixels on every side`,
      );
    }
    const scale = fitScale(width, height);
    if (scale >= 1.0) {
      return this;
    }
    const targetWidth = Math.round(width * scale);
    const targetHeight = Math.round(height * scale);
    if (targetWidth < MIN_IMAGE_SIDE || targetHeight < MIN_IMAGE_SIDE) {
      throw JevError.config(
        `image is ${width}x${height}; fitting it under the ${MAX_IMAGE_SIDE}-pixel limit would make it ${targetWidth}x${targetHeight}, below the ${MIN_IMAGE_SIDE}-pixel minimum on every side`,
      );
    }
    let outBuf: Buffer;
    try {
      outBuf = await sharp(this.data)
        .resize(targetWidth, targetHeight, {
          fit: "fill",
          kernel: sharp.kernel.lanczos3,
        })
        .jpeg({ quality: RESAMPLE_JPEG_QUALITY })
        .toBuffer();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw JevError.config(`image cannot be resized: ${msg}`);
    }
    if (outBuf.byteLength > MAX_IMAGE_BYTES) {
      throw JevError.config(
        `image is ${outBuf.byteLength} bytes after fitting it to ${targetWidth}x${targetHeight}; the API limit is ${MAX_IMAGE_BYTES} bytes`,
      );
    }
    return new ImageAsset(this.reference, new Uint8Array(outBuf), "jpeg");
  }
}

function dataUrlPayload(text: string): string | undefined {
  if (!text.startsWith("data:")) {
    return undefined;
  }
  const commaIdx = text.indexOf(",");
  if (commaIdx === -1) {
    return undefined;
  }
  const meta = text.slice(5, commaIdx);
  if (!meta.includes(";base64")) {
    return undefined;
  }
  return text.slice(commaIdx + 1);
}

export async function fitDataUrls(value: JsonValue): Promise<JsonValue> {
  if (typeof value === "string") {
    const payload = dataUrlPayload(value);
    if (payload !== undefined) {
      const fitted = await ImageAsset.fromBase64(payload).prepared();
      return fitted.toDataUrl();
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (const item of value) {
      out.push(await fitDataUrls(item));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: { [key: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = await fitDataUrls(v);
    }
    return out;
  }
  return value;
}
