// Organisation logos: what may be uploaded, and the clean-up before it is stored.
//
// The type is taken from the bytes, never from the file name or a client-sent type. Only PNG, JPEG and
// WebP are accepted: SVG is refused because it can carry scripts. Metadata (EXIF with GPS positions,
// XMP, text comments, timestamps) is removed, since the logo is shown on public enquiry forms, and
// animations are refused. Nothing is decoded or re-encoded, so no image library is needed.

export const LOGO_MAX_BYTES = 512 * 1024;
export const LOGO_MIN_SIDE = 16;
export const LOGO_MAX_SIDE = 4096;
export type LogoType = "image/png" | "image/jpeg" | "image/webp";
export type CleanLogo = { contentType: LogoType; data: Buffer; width: number; height: number };

/** A reason the upload is refused, with a stable code for the API error. */
export class LogoError extends Error {
  constructor(readonly code: "LOGO_INVALID" | "LOGO_TOO_LARGE" | "LOGO_DIMENSIONS", message: string) { super(message); }
}
const invalid = (why = "Upload a PNG, JPEG or WebP image") => new LogoError("LOGO_INVALID", why);

/** Base64 (optionally a data: URL) to bytes, strictly: anything that is not clean base64 is refused. */
export function decodeBase64Image(input: string): Buffer {
  const raw = input.startsWith("data:") ? input.slice(input.indexOf(",") + 1) : input;
  const text = raw.replace(/\s+/g, "");
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw invalid("The image could not be read");
  if ((text.length / 4) * 3 > LOGO_MAX_BYTES + 3) throw new LogoError("LOGO_TOO_LARGE", "The logo must be 512 KB or smaller");
  return Buffer.from(text, "base64");
}

/** Checks the image and returns it without metadata. Throws LogoError when it cannot be used. */
export function cleanLogo(bytes: Buffer): CleanLogo {
  if (bytes.length > LOGO_MAX_BYTES) throw new LogoError("LOGO_TOO_LARGE", "The logo must be 512 KB or smaller");
  const image = isPng(bytes) ? cleanPng(bytes) : isJpeg(bytes) ? cleanJpeg(bytes) : isWebp(bytes) ? cleanWebp(bytes) : null;
  if (!image) throw invalid();
  const { width, height } = image;
  if (width < LOGO_MIN_SIDE || height < LOGO_MIN_SIDE || width > LOGO_MAX_SIDE || height > LOGO_MAX_SIDE) {
    throw new LogoError("LOGO_DIMENSIONS", `The logo must be between ${LOGO_MIN_SIDE} and ${LOGO_MAX_SIDE.toLocaleString("en-IN")} pixels on each side`);
  }
  return image;
}

// ---------- PNG: keep only the chunks needed to draw the image ----------
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "pHYs", "bKGD"]);
const isPng = (b: Buffer) => b.length > 8 && b.subarray(0, 8).equals(PNG_SIGNATURE);

function cleanPng(b: Buffer): CleanLogo {
  const kept: Buffer[] = [PNG_SIGNATURE];
  let offset = 8, width = 0, height = 0, ended = false, first = true;
  while (offset < b.length) {
    if (offset + 12 > b.length) throw invalid("The PNG file is damaged");
    const length = b.readUInt32BE(offset);
    const type = b.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > b.length) throw invalid("The PNG file is damaged");
    if (first) {
      if (type !== "IHDR" || length !== 13) throw invalid("The PNG file is damaged");
      width = b.readUInt32BE(offset + 8); height = b.readUInt32BE(offset + 12);
      first = false;
    }
    if (type === "acTL") throw invalid("Animated images can't be used as a logo");
    if (PNG_KEEP.has(type)) kept.push(b.subarray(offset, end));
    offset = end;
    if (type === "IEND") { ended = true; break; }
  }
  if (!ended) throw invalid("The PNG file is damaged");
  return { contentType: "image/png", data: Buffer.concat(kept), width, height };
}

// ---------- JPEG: drop APP segments other than JFIF, ICC colour profiles and Adobe, and comments ----------
const isJpeg = (b: Buffer) => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const JPEG_KEEP_APP = new Set([0xe0, 0xe2, 0xee]); // APP0 JFIF, APP2 ICC profile, APP14 Adobe colour transform
const isSof = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function cleanJpeg(b: Buffer): CleanLogo {
  const kept: Buffer[] = [b.subarray(0, 2)];
  let offset = 2, width = 0, height = 0;
  while (offset < b.length) {
    if (b[offset] !== 0xff) throw invalid("The JPEG file is damaged");
    let marker = b[offset + 1] ?? 0;
    while (marker === 0xff) { offset += 1; marker = b[offset + 1] ?? 0; } // fill bytes
    if (marker === 0xd9) { kept.push(b.subarray(offset, offset + 2)); return done(); }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { kept.push(b.subarray(offset, offset + 2)); offset += 2; continue; }
    if (offset + 4 > b.length) throw invalid("The JPEG file is damaged");
    const length = b.readUInt16BE(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > b.length) throw invalid("The JPEG file is damaged");
    if (isSof(marker)) {
      if (length < 7) throw invalid("The JPEG file is damaged");
      height = b.readUInt16BE(offset + 5); width = b.readUInt16BE(offset + 7);
    }
    if (marker === 0xda) { kept.push(b.subarray(offset)); return done(); } // start of scan: image data to the end
    const metadata = (marker >= 0xe0 && marker <= 0xef && !JPEG_KEEP_APP.has(marker)) || marker === 0xfe;
    if (!metadata) kept.push(b.subarray(offset, end));
    offset = end;
  }
  throw invalid("The JPEG file is damaged");
  function done(): CleanLogo {
    if (!width || !height) throw invalid("The JPEG file is damaged");
    return { contentType: "image/jpeg", data: Buffer.concat(kept), width, height };
  }
}

// ---------- WebP: drop EXIF and XMP chunks (and their flags); refuse animations ----------
const isWebp = (b: Buffer) => b.length > 20 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP";

function cleanWebp(b: Buffer): CleanLogo {
  const riffEnd = Math.min(b.length, 8 + b.readUInt32LE(4));
  const chunks: Buffer[] = [];
  let offset = 12, width = 0, height = 0, vp8x: Buffer | null = null, image = false;
  while (offset + 8 <= riffEnd) {
    const fourcc = b.toString("latin1", offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    if (offset + 8 + size > riffEnd) throw invalid("The WebP file is damaged");
    const data = b.subarray(offset + 8, offset + 8 + size);
    if (fourcc === "ANIM" || fourcc === "ANMF") throw invalid("Animated images can't be used as a logo");
    if (fourcc === "VP8X") {
      if (size < 10) throw invalid("The WebP file is damaged");
      if ((data[0] ?? 0) & 0x02) throw invalid("Animated images can't be used as a logo");
      width = data.readUIntLE(4, 3) + 1; height = data.readUIntLE(7, 3) + 1;
      vp8x = Buffer.from(b.subarray(offset, Math.min(end, b.length)));
      vp8x[8] = (vp8x[8] ?? 0) & ~0x0c; // clear the EXIF (0x08) and XMP (0x04) flags
      chunks.push(vp8x);
    } else if (fourcc === "EXIF" || fourcc === "XMP ") {
      // metadata: dropped
    } else {
      if (fourcc === "VP8 " && size >= 10) {
        image = true;
        if (!vp8x) { width = data.readUInt16LE(6) & 0x3fff; height = data.readUInt16LE(8) & 0x3fff; }
      } else if (fourcc === "VP8L" && size >= 5) {
        image = true;
        if (data[0] !== 0x2f) throw invalid("The WebP file is damaged");
        if (!vp8x) { const bits = data.readUInt32LE(1); width = (bits & 0x3fff) + 1; height = ((bits >> 14) & 0x3fff) + 1; }
      }
      chunks.push(b.subarray(offset, Math.min(end, b.length)));
    }
    offset = end;
  }
  if (!image) throw invalid("The WebP file is damaged");
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1"); header.writeUInt32LE(body.length + 4, 4); header.write("WEBP", 8, "latin1");
  return { contentType: "image/webp", data: Buffer.concat([header, body]), width, height };
}
