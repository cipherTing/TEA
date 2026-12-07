import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  detectImageFormat,
  fitDataUrls,
  fitScale,
  formatApiName,
  formatContentType,
  ImageAsset,
  JevError,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
} from "../../src/jev/adapter/index.js";
import type { JsonValue } from "../../src/jev/adapter/types.js";

const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG_SIG = Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3]);

async function makePng(width: number, height: number): Promise<Uint8Array> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 120, g: 180, b: 220 },
    },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}

describe("jev_adapter assets", () => {
  it("detects known signatures and maps content types", () => {
    expect(detectImageFormat(PNG_SIG)).toBe("png");
    expect(detectImageFormat(JPEG_SIG)).toBe("jpeg");
    expect(detectImageFormat(Buffer.from("GIF89a"))).toBe("unknown");
    expect(formatContentType("png")).toBe("image/png");
    expect(formatContentType("jpeg")).toBe("image/jpeg");
    expect(formatContentType("unknown")).toBe("application/octet-stream");
    expect(formatApiName("png")).toBe("png");
    expect(formatApiName("jpeg")).toBe("jpg");
    expect(formatApiName("unknown")).toBeUndefined();
  });

  it("computes tighter of side and pixel area fit scales", () => {
    expect(fitScale(1268, 2756)).toBeCloseTo(1568 / 2756, 9);
    expect(fitScale(1568, 1568)).toBe(1.0);
  });

  it("rejects images below minimum side 280px", async () => {
    const tiny = ImageAsset.fromBytes(await makePng(10, 10));
    await expect(tiny.prepared()).rejects.toThrow(/10x10.*at least 280/);
  });

  it("rejects extreme aspect-ratio images (300x3000) with JevError config instead of stretching", async () => {
    const extreme = ImageAsset.fromBytes(await makePng(300, 3000));
    let caught: unknown;
    try {
      await extreme.prepared();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JevError);
    expect((caught as JevError).kind).toBe("config");
    expect((caught as JevError).message).toMatch(/300x3000.*below the 280-pixel minimum/);
  });

  it("scales oversized images once to JPEG within limits", async () => {
    const big = ImageAsset.fromBytes(await makePng(1268, 2756));
    const prepared = await big.prepared();
    expect(prepared.format).toBe("jpeg");
    const meta = await sharp(prepared.data).metadata();
    expect(meta.width).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect(meta.height).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect((meta.width ?? 0) * (meta.height ?? 0)).toBeLessThanOrEqual(MAX_IMAGE_PIXELS);
  });

  it("leaves in-range images byte-for-byte untouched", async () => {
    const raw = await makePng(800, 600);
    const asset = ImageAsset.fromBytes(raw);
    const prepared = await asset.prepared();
    expect(Buffer.from(prepared.data).equals(Buffer.from(raw))).toBe(true);
    expect(prepared.format).toBe("png");
  });

  it("recursively resizes embedded data URLs in state", async () => {
    const encoded = Buffer.from(await makePng(1268, 2756)).toString("base64");
    const state: JsonValue = {
      parts: [
        { type: "text", text: "look at this" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${encoded}` } },
      ],
    };
    const fitted = (await fitDataUrls(state)) as {
      parts: Array<{ text?: string; image_url?: { url: string } }>;
    };
    const url = fitted.parts[1].image_url?.url ?? "";
    expect(url.startsWith("data:image/jpeg;base64,")).toBe(true);
    const decoded = Buffer.from(url.replace("data:image/jpeg;base64,", ""), "base64");
    const meta = await sharp(decoded).metadata();
    expect(meta.width).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect(meta.height).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect(fitted.parts[0].text).toBe("look at this");
  });

  it("rejects invalid base64 data URLs while keeping valid references", async () => {
    await expect(
      fitDataUrls({
        note: "data:image/png;base64,not-really-an-image!!",
        link: "https://example.com/a.png",
      }),
    ).rejects.toThrow(/valid base64/);
  });

  it("supports strict base64 decoding and custom references", () => {
    const b64 = Buffer.from(PNG_SIG).toString("base64");
    const wrapped = `${b64.slice(0, 6)}\n${b64.slice(6)}`;
    const asset = ImageAsset.fromBase64(wrapped);
    expect(Buffer.from(asset.data).equals(Buffer.from(PNG_SIG))).toBe(true);
    expect(asset.format).toBe("png");
    expect(asset.toBase64()).toBe(b64);
    expect(() => ImageAsset.fromBase64("not base64!!")).toThrow();

    const custom = asset.withReference("photo-1");
    expect(custom.reference).toBe("photo-1");
  });
});
