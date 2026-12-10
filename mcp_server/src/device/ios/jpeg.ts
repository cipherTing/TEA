function isJpegSofMarker(marker: number): boolean {
  // SOF0..SOF15 except DHT (0xC4), JPG (0xC8), DAC (0xCC)
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  );
}

/**
 * Parses physical pixel dimensions from a JPEG SOF0/SOF2 (or other SOF*) segment,
 * accurately skipping APP0/APP1/EXIF segments so embedded thumbnails are ignored.
 */
export function parseJpegDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      return null;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) return null;

    const marker = buf[offset]!;
    offset += 1;

    if (
      marker === 0x00 ||
      marker === 0x01 ||
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS reached without encountering an SOF frame
      return null;
    }

    if (offset + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) {
      return null;
    }

    if (isJpegSofMarker(marker)) {
      if (segLen < 7 || offset + 7 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }

    offset += segLen;
  }

  return null;
}
