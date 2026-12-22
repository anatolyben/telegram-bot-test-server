// What the bytes of an image say about it.

/** The image type and size of stored bytes, or null for anything else. */
export function imageInfo(bytes) {
  const latin = (from, to) => bytes.toString("latin1", from, to);
  if (bytes.length >= 24 && latin(0, 8) === "\x89PNG\r\n\x1a\n") {
    return {
      mime_type: "image/png",
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
    };
  }
  if (bytes.length >= 10 && latin(0, 4) === "GIF8") {
    return {
      mime_type: "image/gif",
      width: bytes.readUInt16LE(6),
      height: bytes.readUInt16LE(8),
    };
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    // A JPEG's frame header (SOF0 to SOF15, but not DHT, JPG or DAC) holds it.
    for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        ![0xc4, 0xc8, 0xcc].includes(marker)
      ) {
        return {
          mime_type: "image/jpeg",
          width: bytes.readUInt16BE(at + 7),
          height: bytes.readUInt16BE(at + 5),
        };
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
    return { mime_type: "image/jpeg", width: null, height: null };
  }
  if (bytes.length >= 30 && latin(0, 4) === "RIFF" && latin(8, 12) === "WEBP") {
    const chunk = latin(12, 16);
    let size = [null, null];
    if (chunk === "VP8X") {
      size = [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    } else if (chunk === "VP8 ") {
      size = [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    } else if (chunk === "VP8L") {
      size = [
        1 + (bytes[21] | ((bytes[22] & 0x3f) << 8)),
        1 + ((bytes[22] >> 6) | (bytes[23] << 2) | ((bytes[24] & 0x0f) << 10)),
      ];
    }
    return { mime_type: "image/webp", width: size[0], height: size[1] };
  }
  return null;
}

/** An image's width and height, or null when its header is unreadable. */
export function imageSides(bytes) {
  let { width, height } = imageInfo(bytes) ?? {};
  if (isBmp(bytes)) {
    // A height below zero stores the rows from the top.
    width = bytes.readInt32LE(18);
    height = Math.abs(bytes.readInt32LE(22));
  }
  return width > 0 && height > 0 ? [width, height] : null;
}

const isBmp = (bytes) =>
  bytes.length >= 26 && bytes.toString("latin1", 0, 2) === "BM";

/** Whether a PNG reaches its last chunk. */
function isWholePng(bytes) {
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (bytes.toString("latin1", at + 4, at + 8) === "IEND") {
      return end <= bytes.length;
    }
    at = end;
  }
  return false;
}

// The brands of still images in the container MP4 uses.
const STILL_BRANDS = /^(avi[fs]|hei[cfmsx]|hev[cmsx]|mif1|msf1)$/;

/**
 * Whether Telegram takes the bytes as a photo, as it answered for each: a
 * JPEG, PNG, GIF, WebP or BMP image, or an MP4 video, of which it takes a
 * frame; not HEIC, AVIF, TIFF or SVG, nor a PNG cut short, though a JPEG may
 * be. Only headers are read, so a damaged image still passes.
 */
export function isPhoto(bytes) {
  const info = imageInfo(bytes);
  if (info?.mime_type === "image/png" && !isWholePng(bytes)) return false;
  if (info || isBmp(bytes)) return imageSides(bytes) !== null;
  return (
    bytes.toString("latin1", 4, 8) === "ftyp" &&
    !STILL_BRANDS.test(bytes.toString("latin1", 8, 12))
  );
}
