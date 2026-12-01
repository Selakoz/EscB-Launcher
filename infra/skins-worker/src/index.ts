// EscapeBook skins worker.
//
// Serves Minecraft skins stored directly in Cloudflare D1 as BLOBs (no R2,
// no external object storage). Public reads are cacheable; uploads/deletes
// require a bearer token issued by the EscapeBook auth worker.
//
// Routes:
//   GET    /api/skins/:nickname.png    -> PNG bytes (default Steve if absent)
//   GET    /api/skins/:nickname.json   -> CustomSkinLoader profile (see below)
//   GET    /api/skins/textures/:file   -> CSL texture alias, same PNG bytes
//   GET    /api/skins/:nickname/info   -> JSON metadata
//   GET    /api/skins/:nickname/face.png -> 64x64 head preview (avatar)
//   POST   /api/skins/upload           -> multipart/form-data, field "file"
//   DELETE /api/skins                  -> removes the caller's skin
//
// Auth contract (implemented by the auth worker):
//   GET  /auth/validate
//        Authorization: Bearer <session_token>
//        X-HWID: <device id>   (empty string when the caller sends no device id)
//   200  { "valid": true, "nickname": "<MC nickname>" }
//        ({ "ok": true, "nickname": "..." } is also accepted)
//   401  anything else
//
// In production the call goes through the AUTH service binding. Fetching
// another Worker over the public *.workers.dev hostname is answered with a 404
// by Cloudflare's same-zone routing, so AUTH_WORKER_URL is only a fallback for
// local development. While neither is configured, uploads/deletes fail closed
// with 503.

interface Env {
  DB: D1Database;
  // Service binding to the auth worker (see wrangler.toml). This is the only
  // reliable way to call another Worker from Cloudflare: same-zone subrequests
  // over the public *.workers.dev hostname are answered with a 404 at the edge.
  AUTH?: Fetcher;
  // Base URL of the auth worker, without a trailing slash. Fallback for local
  // development where the service binding cannot be resolved.
  AUTH_WORKER_URL?: string;
}

interface SkinRow {
  skin_data: ArrayBuffer | number[];
  content_type: string;
  size_bytes: number;
  uploaded_at: number;
  updated_at: number;
}

interface SkinInfoRow {
  size_bytes: number;
  uploaded_at: number;
  updated_at: number;
}

const PRIMARY_ORIGIN = "https://escapebook.site";
// The site is reachable under both names. A response may carry only ONE
// Access-Control-Allow-Origin value, so the worker echoes whichever of these
// the browser sent instead of trying to list both.
const ALLOWED_ORIGINS = new Set([
  PRIMARY_ORIGIN,
  "https://www.escapebook.site",
]);
// Local static servers used while developing the website.
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const MAX_SKIN_BYTES = 1_048_576; // 1 MiB
// Cold starts on the auth worker plus a D1 round-trip can exceed a few seconds,
// so allow a little slack before treating the call as a network failure.
const AUTH_TIMEOUT_MS = 10_000;
// Multipart framing adds a small amount on top of the file itself.
const MAX_REQUEST_BYTES = MAX_SKIN_BYTES + 65_536;
const NICKNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Minimal 64x64 Steve skin (classic palette with an EscapeBook gold stripe).
// Generated as a real PNG, so it can be served byte-for-byte.
const DEFAULT_SKIN_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAA+klEQVR42u3a0QnCMBSF4WzhAr64gt0gI1hcwyF8sFMIDuCjI3QYN4jEB6GKScNNbK75DxyooKX5iKVtakwk3XrlQr2d+mCN9gAAAAAAAADAHwPEBli6AGgA+Da9mwCI/cfVA8QG6Ouz3V9en/22z5zfVn+STDnY88E+m2Pg6gCOu27S5gBKtb7rAju4SRNPWnYYnaSp+88OCgAAjQF8DDixsQN6rxQoN2h2gNoKAAA/BrhfN8FKv88MAACAtgCK32xJn+gAAIByAEIIIYQQQgghhBBpci+u6nvxEgAA2gJYel0BAAAAAAAAAADQC6B+8VO6ugwAAMsCPACblbixQVbFYAAAAABJRU5ErkJggg==";

let defaultSkinBytes: Uint8Array | null = null;

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function getDefaultSkin(): Uint8Array {
  if (!defaultSkinBytes) defaultSkinBytes = base64ToBytes(DEFAULT_SKIN_BASE64);
  return defaultSkinBytes;
}

function isAllowedOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin);
}

function corsHeaders(origin: string | null): Headers {
  const headers = new Headers();
  headers.set("Vary", "Origin");
  if (!origin) {
    // Workers/launchers usually send no Origin header; still advertise the
    // canonical site so the response is cacheable and consistent.
    headers.set("Access-Control-Allow-Origin", PRIMARY_ORIGIN);
  } else if (isAllowedOrigin(origin)) {
    // Echo exactly one origin: browsers reject a response that lists several
    // (or "*" together with credentials).
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
  }
  // A disallowed origin gets no allow-origin header: the browser blocks it.
  return headers;
}

function jsonResponse(
  data: unknown,
  status: number,
  origin: string | null,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = corsHeaders(origin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

// Public skin reads are consumed by Minecraft mods and the launcher, not just
// the website, so they must be readable from any origin. These endpoints never
// accept credentials, which is what makes the wildcard safe here.
function publicCorsHeaders(): Headers {
  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function publicJsonResponse(
  data: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = publicCorsHeaders();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function publicErrorResponse(status: number, code: string, message: string): Response {
  return publicJsonResponse({ ok: false, error: code, message }, status);
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  origin: string | null,
): Response {
  return jsonResponse({ ok: false, error: code, message }, status, origin);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function pngResponse(
  bytes: Uint8Array,
  cacheControl: string,
  contentType = "image/png",
): Response {
  const headers = publicCorsHeaders();
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", cacheControl);
  return new Response(toArrayBuffer(bytes), { status: 200, headers });
}

// CustomSkinLoader reads skins from a profile endpoint that must answer with a
// JSON document, not an image. A missing/empty object tells the mod "no custom
// skin here", so it falls back to its default behaviour instead of erroring.
function cslJsonResponse(data: unknown): Response {
  const headers = publicCorsHeaders();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-cache, must-revalidate");
  return new Response(JSON.stringify(data), { status: 200, headers });
}

// D1 returns BLOBs as ArrayBuffer; older runtimes may hand back a byte array.
function toBytes(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(0);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

type PngCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: string };

// Validates the 8-byte PNG signature, the IHDR chunk type and the dimensions
// stored at bytes 16-23 (width then height, both big-endian uint32).
function inspectPng(bytes: Uint8Array): PngCheck {
  if (bytes.byteLength < 24) {
    return { ok: false, reason: "File is too small to be a valid PNG." };
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return { ok: false, reason: "File is not a valid PNG image." };
    }
  }
  // Bytes 12-15 hold the first chunk type, which must be "IHDR".
  const isIhdr =
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52;
  if (!isIhdr) {
    return { ok: false, reason: "PNG is missing the IHDR chunk." };
  }
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  const validSize = width === 64 && (height === 64 || height === 32);
  if (!validSize) {
    return {
      ok: false,
      reason: `Unsupported skin size ${width}x${height}. Expected 64x64 or 64x32.`,
    };
  }
  return { ok: true, width, height };
}

// ---------------------------------------------------------------------------
// Face previews
//
// The front of a Minecraft head is a fixed 8x8 patch at (8, 8) of the skin
// texture, identical for 64x64 and legacy 64x32 skins. `/api/skins/<nick>/face.png`
// serves that patch scaled up with nearest-neighbour sampling, so the site can
// use it as an avatar without downloading the whole skin and cropping it in
// the browser.
//
// Cloudflare Workers cannot run `canvas`, so the few PNG pieces needed here are
// inlined: chunk parsing, unfiltering (filters 0-4), decompression through the
// runtime `DecompressionStream`, and a minimal RGBA encoder. Only what skins
// actually use is supported (8-bit, non-interlaced); anything else falls back
// to the default Steve face instead of failing the request.
// ---------------------------------------------------------------------------

const FACE_CROP_X = 8;
const FACE_CROP_Y = 8;
const FACE_CROP_SIZE = 8;
const FACE_SIZE = 64; // 8x8 patch scaled 8x, still tiny (< 1 KB PNG)
// Stored skins are validated as 64x64/64x32 on upload; this only guards rows
// written to D1 by other means, before any buffer is sized from the header.
const MAX_SKIN_DIMENSION = 1024;
// Faces change only when the player uploads a new skin, so they can be cached
// far longer than the texture itself.
const FACE_CACHE_CONTROL = "public, max-age=3600";

// Precomputed crop of the bundled default skin, used only if the bundled skin
// ever stops decoding. Keeps the avatar endpoint from ever returning an error.
const DEFAULT_FACE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAzElEQVR42u3VsQnCUBQF0OASthYuoNhZausGTmDnAgFdwCXcwNoNRFewUNBKnEAXMP9BPhIl58JtHz+HCynG/e6rze0ULQ8AAAAAAAAAAAAAAAAAAADwIavF9K9rAQAAAAAAAEA1QO5/9NcTfZ8FAAAAAAAAANWZLLfJlqdZsrmJ7kfvswAAAAAAAACgPsB+M092Pdgle789shrdj95nAQAAAAAAAMD3AI6Hc7LXyzOr0X0LAAAAAAAAAJoDGI56jdYCAAAAAAAAgNp5AztxmY7R1OilAAAAAElFTkSuQmCC";

let defaultFacePromise: Promise<Uint8Array> | null = null;

const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface DecodedPng {
  width: number;
  height: number;
  // RGBA, 4 bytes per pixel.
  data: Uint8Array;
}

interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  palette: Uint8Array | null;
  paletteAlpha: Uint8Array | null;
  idat: Uint8Array[];
}

// Walks the chunk list and keeps only the chunks a skin crop needs. Ancillary
// chunks (gAMA, sRGB, pHYs, ...) are skipped by their declared length.
function parsePngChunks(bytes: Uint8Array): PngHeader {
  const header: PngHeader = {
    width: 0,
    height: 0,
    bitDepth: 0,
    colorType: 0,
    interlace: 0,
    palette: null,
    paletteAlpha: null,
    idat: [],
  };
  let sawHeader = false;
  let offset = PNG_SIGNATURE.length;

  while (offset + 8 <= bytes.byteLength) {
    const length = readUint32BE(bytes, offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new Error("PNG chunk is truncated.");
    }
    const type = String.fromCharCode(
      bytes[typeStart],
      bytes[typeStart + 1],
      bytes[typeStart + 2],
      bytes[typeStart + 3],
    );

    if (type === "IHDR") {
      if (length < 13) throw new Error("PNG IHDR chunk is too short.");
      header.width = readUint32BE(bytes, dataStart);
      header.height = readUint32BE(bytes, dataStart + 4);
      header.bitDepth = bytes[dataStart + 8];
      header.colorType = bytes[dataStart + 9];
      header.interlace = bytes[dataStart + 12];
      sawHeader = true;
    } else if (type === "PLTE") {
      header.palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      header.paletteAlpha = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      header.idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawHeader) throw new Error("PNG is missing the IHDR chunk.");
  return header;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

// PNG data is a zlib stream; "deflate" in the Compression Streams API is the
// zlib wrapper (not raw deflate), which is exactly what IDAT holds. The output
// is capped at the size implied by IHDR: a hand-crafted 1 MB blob could
// otherwise inflate to hundreds of MB before anything checks it.
async function inflateZlib(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("PNG image data is larger than its header declares.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return concatBytes(chunks);
}

async function deflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Reverses the per-scanline filters (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth).
function unfilterPng(
  raw: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number,
): Uint8Array {
  const stride = width * bytesPerPixel;
  if (raw.byteLength < (stride + 1) * height) {
    throw new Error("PNG image data is truncated.");
  }

  const out = new Uint8Array(stride * height);
  let pos = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    const prevStart = rowStart - stride;

    for (let x = 0; x < stride; x++) {
      const value = raw[pos++];
      const a = x >= bytesPerPixel ? out[rowStart + x - bytesPerPixel] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = x >= bytesPerPixel && y > 0 ? out[prevStart + x - bytesPerPixel] : 0;

      let restored: number;
      switch (filter) {
        case 0:
          restored = value;
          break;
        case 1:
          restored = value + a;
          break;
        case 2:
          restored = value + b;
          break;
        case 3:
          restored = value + ((a + b) >> 1);
          break;
        case 4:
          restored = value + paeth(a, b, c);
          break;
        default:
          throw new Error(`Unsupported PNG filter ${filter}.`);
      }

      out[rowStart + x] = restored & 0xff;
    }
  }

  return out;
}

// Expands grayscale/RGB/palette pixels to RGBA so the crop has one code path.
function pngToRgba(header: PngHeader, pixels: Uint8Array): Uint8Array {
  const count = header.width * header.height;
  const rgba = new Uint8Array(count * 4);
  let src = 0;

  for (let i = 0; i < count; i++) {
    const dst = i * 4;

    if (header.colorType === 0) {
      const v = pixels[src];
      src += 1;
      rgba[dst] = v;
      rgba[dst + 1] = v;
      rgba[dst + 2] = v;
      rgba[dst + 3] = 255;
    } else if (header.colorType === 2) {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src + 1];
      rgba[dst + 2] = pixels[src + 2];
      rgba[dst + 3] = 255;
      src += 3;
    } else if (header.colorType === 3) {
      const index = pixels[src];
      src += 1;
      const palette = header.palette;
      if (palette && index * 3 + 2 < palette.byteLength) {
        rgba[dst] = palette[index * 3];
        rgba[dst + 1] = palette[index * 3 + 1];
        rgba[dst + 2] = palette[index * 3 + 2];
      }
      const alpha = header.paletteAlpha;
      rgba[dst + 3] =
        alpha && index < alpha.byteLength ? alpha[index] : 255;
    } else if (header.colorType === 4) {
      const v = pixels[src];
      rgba[dst] = v;
      rgba[dst + 1] = v;
      rgba[dst + 2] = v;
      rgba[dst + 3] = pixels[src + 1];
      src += 2;
    } else {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src + 1];
      rgba[dst + 2] = pixels[src + 2];
      rgba[dst + 3] = pixels[src + 3];
      src += 4;
    }
  }

  return rgba;
}

async function decodeSkinPng(bytes: Uint8Array): Promise<DecodedPng> {
  if (bytes.byteLength < 33) throw new Error("PNG is too small to be a skin.");
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("File is not a valid PNG.");
  }

  const header = parsePngChunks(bytes);

  // Legacy 64x32 skins keep the face patch at the same coordinates; anything
  // narrower is not a Minecraft skin.
  if (
    header.width < FACE_CROP_X + FACE_CROP_SIZE ||
    header.height < FACE_CROP_Y + FACE_CROP_SIZE
  ) {
    throw new Error(`Skin is too small (${header.width}x${header.height}).`);
  }
  if (header.width > MAX_SKIN_DIMENSION || header.height > MAX_SKIN_DIMENSION) {
    throw new Error(`Skin is too large (${header.width}x${header.height}).`);
  }
  if (header.bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth ${header.bitDepth}.`);
  }
  if (header.interlace !== 0) {
    throw new Error("Interlaced PNG skins are not supported.");
  }

  const channels = PNG_CHANNELS[header.colorType];
  if (!channels) {
    throw new Error(`Unsupported PNG color type ${header.colorType}.`);
  }
  if (header.colorType === 3 && !header.palette) {
    throw new Error("Indexed PNG skin is missing its palette.");
  }
  if (header.idat.length === 0) {
    throw new Error("PNG has no IDAT data.");
  }

  const inflated = await inflateZlib(
    concatBytes(header.idat),
    (header.width * channels + 1) * header.height,
  );
  const pixels = unfilterPng(inflated, header.width, header.height, channels);

  return {
    width: header.width,
    height: header.height,
    data: pngToRgba(header, pixels),
  };
}

// Nearest-neighbour enlargement: every source pixel becomes an 8x8 block, so
// the result stays crisp instead of picking up anti-aliasing blur.
function cropFace(decoded: DecodedPng): Uint8Array {
  const scale = FACE_SIZE / FACE_CROP_SIZE;
  const out = new Uint8Array(FACE_SIZE * FACE_SIZE * 4);
  const row = new Uint8Array(FACE_SIZE * 4);

  for (let y = 0; y < FACE_CROP_SIZE; y++) {
    for (let x = 0; x < FACE_CROP_SIZE; x++) {
      const src =
        ((FACE_CROP_Y + y) * decoded.width + FACE_CROP_X + x) * 4;
      const r = decoded.data[src];
      const g = decoded.data[src + 1];
      const b = decoded.data[src + 2];
      const a = decoded.data[src + 3];

      for (let sx = 0; sx < scale; sx++) {
        const dst = (x * scale + sx) * 4;
        row[dst] = r;
        row[dst + 1] = g;
        row[dst + 2] = b;
        row[dst + 3] = a;
      }
    }

    for (let sy = 0; sy < scale; sy++) {
      out.set(row, (y * scale + sy) * FACE_SIZE * 4);
    }
  }

  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function writeUint32BE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  writeUint32BE(out, 0, data.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  out.set(data, 8);
  writeUint32BE(out, 8 + data.byteLength, crc32(out, 4, 8 + data.byteLength));
  return out;
}

// Encodes the 64x64 RGBA avatar. Rows of a pixel-art enlargement repeat
// exactly, so the "Up" filter (2) turns most of the image into zero deltas and
// deflate brings the PNG down to a few hundred bytes.
async function encodeFacePng(rgba: Uint8Array): Promise<Uint8Array> {
  const stride = FACE_SIZE * 4;
  const filtered = new Uint8Array((stride + 1) * FACE_SIZE);

  for (let y = 0; y < FACE_SIZE; y++) {
    const rowStart = y * (stride + 1);
    const srcStart = y * stride;

    if (y === 0) {
      filtered[rowStart] = 0;
      filtered.set(rgba.subarray(srcStart, srcStart + stride), rowStart + 1);
    } else {
      filtered[rowStart] = 2;
      for (let i = 0; i < stride; i++) {
        filtered[rowStart + 1 + i] =
          (rgba[srcStart + i] - rgba[srcStart - stride + i]) & 0xff;
      }
    }
  }

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, FACE_SIZE);
  writeUint32BE(ihdr, 4, FACE_SIZE);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter method: adaptive
  ihdr[12] = 0; // interlace: none

  const idat = await deflateZlib(filtered);

  return concatBytes([
    new Uint8Array(PNG_SIGNATURE),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

// Default Steve avatar: cropped from the same bundled skin the .png endpoint
// serves, so a missing skin looks identical in both places.
function getDefaultFace(): Promise<Uint8Array> {
  if (!defaultFacePromise) {
    defaultFacePromise = (async () => {
      try {
        return await encodeFacePng(cropFace(await decodeSkinPng(getDefaultSkin())));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(
          `skins-worker: could not crop the bundled default skin (${reason}); using the bundled face`,
        );
        return base64ToBytes(DEFAULT_FACE_BASE64);
      }
    })();
  }
  return defaultFacePromise;
}

async function handleGetFace(nicknameRaw: string, env: Env): Promise<Response> {
  const nickname = parseFaceNickname(nicknameRaw.replace(/\.png$/i, ""));

  // Avatars back <img src> on the site: a malformed or unknown nickname gets
  // the default face instead of an error, so a card never shows a broken image.
  if (!nickname) {
    return pngResponse(await getDefaultFace(), FACE_CACHE_CONTROL);
  }

  let skin: Uint8Array | null = null;
  try {
    const row = await env.DB.prepare("SELECT skin_data FROM skins WHERE nickname = ?")
      .bind(nickname)
      .first<{ skin_data: unknown }>();
    if (row) {
      const bytes = toBytes(row.skin_data);
      if (bytes.byteLength > 0) skin = bytes;
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`skins-worker: D1 face read failed for "${nickname}": ${reason}`);
  }

  if (skin) {
    try {
      return pngResponse(
        await encodeFacePng(cropFace(await decodeSkinPng(skin))),
        FACE_CACHE_CONTROL,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(
        `skins-worker: face crop failed for "${nickname}" (${reason}); serving default face`,
      );
    }
  }

  return pngResponse(await getDefaultFace(), FACE_CACHE_CONTROL);
}

type AuthResult =
  | { ok: true; nickname: string }
  | { ok: false; response: Response };

interface AuthValidatePayload {
  valid?: unknown;
  ok?: unknown;
  nickname?: unknown;
  error?: unknown;
}

function parseBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

// Device-bound uploads (launcher) send X-HWID; web uploads do not. Forward the
// header untouched so the auth worker can enforce the HWID binding.
function parseHwid(request: Request): string | null {
  const header = request.headers.get("X-HWID");
  if (!header) return null;
  const trimmed = header.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Normalizes the configured auth worker base URL. Variables edited in the
// Dashboard are easy to break (wrapping quotes, missing scheme, trailing
// slashes) and every one of those mistakes makes fetch() throw, which then
// surfaces as a generic 503.
function resolveAuthBaseUrl(env: Env): string | null {
  const raw = env.AUTH_WORKER_URL;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^["']+|["']+$/g, "").trim();
  if (trimmed.length === 0) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
}

// Validates the bearer token against the auth worker. Fails closed.
async function authenticate(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<AuthResult> {
  const token = parseBearerToken(request);
  if (!token) {
    return {
      ok: false,
      response: errorResponse(
        401,
        "missing_token",
        "Authorization: Bearer <token> header is required.",
        origin,
      ),
    };
  }

  const authBinding = env.AUTH;
  const authUrl = resolveAuthBaseUrl(env);
  if (!authBinding && !authUrl) {
    console.error(
      "skins-worker: neither the AUTH service binding nor AUTH_WORKER_URL is configured",
    );
    return {
      ok: false,
      response: errorResponse(
        503,
        "auth_unavailable",
        "AUTH_WORKER_URL missing",
        origin,
      ),
    };
  }

  // A service binding only uses the path; the hostname is ignored. When the
  // binding is absent (local dev) the configured URL is used instead.
  const validateUrl = authUrl
    ? `${authUrl}/auth/validate`
    : "https://escapebook-auth/auth/validate";
  const route = authBinding ? "AUTH service binding" : validateUrl;
  const hwid = parseHwid(request);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  try {
    const init: RequestInit = {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        // Always send the header (empty means "no device binding") so the
        // auth worker sees a consistent request shape.
        "X-HWID": hwid ?? "",
        Accept: "application/json",
      },
      signal: controller.signal,
    };

    let response: Response | null = null;
    if (authBinding) {
      try {
        response = await authBinding.fetch(validateUrl, init);
      } catch (error) {
        const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        console.error("Auth validation failed:", error);
        console.error(
          `skins-worker: AUTH service binding call failed (${reason}); falling back to ${validateUrl}`,
        );
      }
    }
    if (response === null) {
      response = await fetch(validateUrl, init);
    }

    let authData: AuthValidatePayload = {};
    let bodyParsed = false;
    try {
      authData = (await response.json()) as AuthValidatePayload;
      bodyParsed = true;
    } catch {
      console.error(
        `skins-worker: auth worker returned a non-JSON response (HTTP ${response.status}) via ${route}`,
      );
    }

    const upstreamError =
      typeof authData.error === "string" ? authData.error : `http_${response.status}`;

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        console.error(
          `skins-worker: auth rejected the token (HTTP ${response.status}: ${upstreamError})`,
        );
        return {
          ok: false,
          response: errorResponse(401, "invalid_token", "The provided token is not valid.", origin),
        };
      }
      console.error(
        `skins-worker: auth worker returned HTTP ${response.status} (${upstreamError}) via ${route}`,
      );
      return {
        ok: false,
        response: errorResponse(
          503,
          "auth_unavailable",
          "The authentication service is unavailable. Try again later.",
          origin,
        ),
      };
    }

    if (!bodyParsed) {
      return {
        ok: false,
        response: errorResponse(502, "bad_auth_response", "Invalid auth response.", origin),
      };
    }

    const approved = authData.valid === true || authData.ok === true;
    const nickname = typeof authData.nickname === "string" ? authData.nickname : "";
    if (!approved || !NICKNAME_RE.test(nickname)) {
      console.error(`skins-worker: auth rejected the token (${upstreamError})`);
      return {
        ok: false,
        response: errorResponse(401, "invalid_token", "The provided token is not valid.", origin),
      };
    }

    return { ok: true, nickname };
  } catch (error) {
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.error("Auth validation failed:", error);
    console.error(`skins-worker: auth request via ${route} failed (${reason})`);
    return {
      ok: false,
      response: errorResponse(
        503,
        "auth_unavailable",
        "The authentication service is unavailable. Try again later.",
        origin,
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseNickname(raw: string | null): string | null {
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return NICKNAME_RE.test(decoded) ? decoded : null;
}

// Face URLs come from the site's markup, where a stale or malformed nickname
// must still render something. Accept anything nickname-shaped (a little wider
// than the strict 3-16 rule so a typo still resolves to the default face), and
// skip the D1 lookup entirely for anything else.
const FACE_NICKNAME_RE = /^[A-Za-z0-9_]{1,64}$/;

function parseFaceNickname(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return FACE_NICKNAME_RE.test(decoded) ? decoded : null;
}

async function handleGetSkin(
  nicknameRaw: string,
  env: Env,
): Promise<Response> {
  const nickname = parseNickname(nicknameRaw);
  if (!nickname) {
    return publicErrorResponse(
      400,
      "invalid_nickname",
      "Nickname must be 3-16 characters: letters, digits or underscore.",
    );
  }

  try {
    const row = await env.DB.prepare(
      "SELECT skin_data, content_type FROM skins WHERE nickname = ?",
    )
      .bind(nickname)
      .first<SkinRow>();

    if (!row) {
      return pngResponse(
        getDefaultSkin(),
        "public, max-age=60, stale-while-revalidate=300",
      );
    }

    const bytes = toBytes(row.skin_data);
    if (bytes.byteLength === 0) {
      console.error(`skins-worker: empty skin_data for "${nickname}", serving default`);
      return pngResponse(
        getDefaultSkin(),
        "public, max-age=60, stale-while-revalidate=300",
      );
    }

    // Revalidate on every join so a changed skin is picked up immediately
    // instead of being served from a stale hour-long cache.
    return pngResponse(
      bytes,
      "no-cache, must-revalidate",
      row.content_type || "image/png",
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`skins-worker: D1 read failed for "${nickname}": ${reason}`);
    // Never fail the game client: fall back to the default skin.
    return pngResponse(getDefaultSkin(), "public, max-age=30");
  }
}

// Serves the CustomSkinLoader profile for `<nickname>.json`. The bundled
// CustomSkinLoader 15.1 uses the CustomSkinAPI schema, where `skin` and `cape`
// are plain strings (or null). A nested `{ url, model }` object makes Gson
// fail with "Expected a string but was BEGIN_OBJECT at path $.skin", which
// aborts skin loading entirely, so the response stays flat.
//
// `skin` must stay a RELATIVE filename: CSL 15.x concatenates the `root` from
// its config with "textures/" and the value, so an absolute URL produces
// ".../api/skins/textures/https://..." and the texture never loads.
async function handleGetSkinJson(
  nicknameRaw: string,
  env: Env,
): Promise<Response> {
  const nickname = parseNickname(nicknameRaw.replace(/\.json$/i, ""));
  if (!nickname) {
    console.warn(`skins-worker: invalid nickname in .json request: "${nicknameRaw}"`);
    return cslJsonResponse({});
  }

  try {
    const row = await env.DB.prepare("SELECT 1 AS present FROM skins WHERE nickname = ?")
      .bind(nickname)
      .first<{ present: number }>();

    if (!row) {
      return cslJsonResponse({});
    }

    const cslResponse = {
      skin: `${nickname}.png`, // Relative path, CSL will append this to the 'root' URL
      cape: null,
    };
    return cslJsonResponse(cslResponse);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`skins-worker: D1 json read failed for "${nickname}": ${reason}`);
    return cslJsonResponse({});
  }
}

async function handleGetInfo(
  nicknameRaw: string,
  env: Env,
): Promise<Response> {
  const nickname = parseNickname(nicknameRaw);
  if (!nickname) {
    return publicErrorResponse(
      400,
      "invalid_nickname",
      "Nickname must be 3-16 characters: letters, digits or underscore.",
    );
  }

  try {
    const row = await env.DB.prepare(
      "SELECT size_bytes, uploaded_at, updated_at FROM skins WHERE nickname = ?",
    )
      .bind(nickname)
      .first<SkinInfoRow>();

    if (!row) {
      return publicJsonResponse({
        nickname,
        exists: false,
        size_bytes: null,
        uploaded_at: null,
        updated_at: null,
      }, 200);
    }

    return publicJsonResponse({
      nickname,
      exists: true,
      size_bytes: row.size_bytes,
      uploaded_at: row.uploaded_at,
      updated_at: row.updated_at,
    }, 200);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`skins-worker: D1 info query failed for "${nickname}": ${reason}`);
    return publicErrorResponse(500, "storage_error", "Could not read skin metadata.");
  }
}

async function handleUpload(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const auth = await authenticate(request, env, origin);
  if (!auth.ok) return auth.response;
  const nickname = auth.nickname;

  const declaredLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return errorResponse(
      413,
      "payload_too_large",
      "Skin file is too large. Maximum size is 1 MB.",
      origin,
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return errorResponse(
      400,
      "invalid_multipart",
      "Request body must be multipart/form-data with a 'file' field.",
      origin,
    );
  }

  // workers-types types FormData.get() as string | null even though the
  // runtime returns a File for file parts, so widen it explicitly.
  const entry = form.get("file") as unknown as File | string | null;
  if (entry === null || typeof entry === "string") {
    return errorResponse(
      400,
      "missing_file",
      "Form field 'file' with a PNG image is required.",
      origin,
    );
  }

  if (entry.size > MAX_SKIN_BYTES) {
    return errorResponse(
      413,
      "payload_too_large",
      "Skin file is too large. Maximum size is 1 MB.",
      origin,
    );
  }

  if (entry.type && entry.type !== "image/png") {
    return errorResponse(400, "invalid_type", "Only image/png files are accepted.", origin);
  }

  let data: ArrayBuffer;
  try {
    data = await entry.arrayBuffer();
  } catch {
    return errorResponse(400, "unreadable_file", "Could not read the uploaded file.", origin);
  }

  if (data.byteLength === 0) {
    return errorResponse(400, "empty_file", "The uploaded file is empty.", origin);
  }
  if (data.byteLength > MAX_SKIN_BYTES) {
    return errorResponse(
      413,
      "payload_too_large",
      "Skin file is too large. Maximum size is 1 MB.",
      origin,
    );
  }

  const check = inspectPng(new Uint8Array(data));
  if (!check.ok) {
    return errorResponse(400, "invalid_png", check.reason, origin);
  }

  const now = Math.floor(Date.now() / 1000);
  try {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO skins (nickname, skin_data, content_type, size_bytes, uploaded_at, updated_at) " +
        "VALUES (?, ?, 'image/png', ?, COALESCE((SELECT uploaded_at FROM skins WHERE nickname = ?), ?), ?)",
    )
      .bind(nickname, data, data.byteLength, nickname, now, now)
      .run();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`skins-worker: D1 upsert failed for "${nickname}": ${reason}`);
    return errorResponse(500, "storage_error", "Could not save the skin. Try again later.", origin);
  }

  console.log(
    `skins-worker: skin saved for "${nickname}" (${data.byteLength} bytes, ${check.width}x${check.height})`,
  );

  return jsonResponse(
    {
      ok: true,
      nickname,
      url: `/api/skins/${encodeURIComponent(nickname)}.png`,
    },
    200,
    origin,
    { "Cache-Control": "no-store" },
  );
}

async function handleDelete(
  request: Request,
  env: Env,
  origin: string | null,
  url: URL,
): Promise<Response> {
  const auth = await authenticate(request, env, origin);
  if (!auth.ok) return auth.response;

  // The auth context is authoritative; ?nickname= is only a fallback for
  // auth implementations that do not echo the nickname back.
  const queryNickname = parseNickname(url.searchParams.get("nickname"));
  const nickname = NICKNAME_RE.test(auth.nickname) ? auth.nickname : queryNickname;

  if (!nickname) {
    return errorResponse(
      400,
      "invalid_nickname",
      "Nickname must be 3-16 characters: letters, digits or underscore.",
      origin,
    );
  }

  try {
    await env.DB.prepare("DELETE FROM skins WHERE nickname = ?").bind(nickname).run();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`skins-worker: D1 delete failed for "${nickname}": ${reason}`);
    return errorResponse(500, "storage_error", "Could not delete the skin. Try again later.", origin);
  }

  console.log(`skins-worker: skin deleted for "${nickname}"`);
  return jsonResponse({ ok: true }, 200, origin, { "Cache-Control": "no-store" });
}

// Preflight for the browser: a multipart upload with an Authorization header is
// not a "simple" request, so the browser asks first. Always answer 204; only
// allowed origins receive Access-Control-Allow-Origin (see corsHeaders).
function handleOptions(request: Request): Response {
  const origin = request.headers.get("Origin");
  const headers = corsHeaders(origin);
  headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-HWID");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(null, { status: 204, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin");

    try {
      if (request.method === "OPTIONS") {
        return handleOptions(request);
      }

      const url = new URL(request.url);
      const path = url.pathname;

      // Authenticated: upload. Checked before the public skin branch below so
      // that "upload" is never mistaken for a nickname.
      if (path === "/api/skins/upload") {
        if (request.method !== "POST") {
          return errorResponse(405, "method_not_allowed", "Use POST for this endpoint.", origin);
        }
        return await handleUpload(request, env, origin);
      }

      // Authenticated: delete.
      if (path === "/api/skins") {
        if (request.method !== "DELETE") {
          return errorResponse(405, "method_not_allowed", "Use DELETE for this endpoint.", origin);
        }
        return await handleDelete(request, env, origin, url);
      }

      // Public skin endpoints. Parse the pathname by hand instead of relying on
      // router parameter matching: CustomSkinLoader requests `<nickname>.json`
      // and the extension must be stripped before the D1 lookup, while the
      // plain `.png` form keeps serving the image bytes.
      if (path.startsWith("/api/skins/")) {
        if (request.method !== "GET") {
          return publicErrorResponse(405, "method_not_allowed", "Use GET for this endpoint.");
        }

        const fullPath = path.slice("/api/skins/".length);

        // CustomSkinAPI resolves profile files against `root + "textures/"`.
        // Alias that path to the same stored skin so both CSL and direct
        // `/api/skins/<nick>.png` requests work.
        if (/^textures\//i.test(fullPath)) {
          const file = fullPath.slice("textures/".length);
          if (!/\.png$/i.test(file)) {
            return publicErrorResponse(404, "not_found", "Texture not found.");
          }
          return await handleGetSkin(file.slice(0, -".png".length), env);
        }

        // Avatar: /api/skins/<nickname>/face.png (a bare /face works too).
        // Checked before the generic handlers so "face.png" is never mistaken
        // for a nickname.
        const faceMatch = /^(.+)\/face(?:\.png)?$/i.exec(fullPath);
        if (faceMatch) {
          return await handleGetFace(faceMatch[1], env);
        }

        // Metadata: /api/skins/<nickname>/info
        if (/\/info$/i.test(fullPath)) {
          return await handleGetInfo(fullPath.slice(0, -"/info".length), env);
        }

        const isJsonRequest = /\.json$/i.test(fullPath);
        const cleanNickname = fullPath.replace(/\.(json|png)$/i, "");
        if (!cleanNickname) {
          return publicErrorResponse(
            400,
            "missing_nickname",
            "A nickname is required after /api/skins/.",
          );
        }

        if (isJsonRequest) {
          // CustomSkinLoader profile (always JSON, even for unknown players).
          return await handleGetSkinJson(cleanNickname, env);
        }

        // PNG bytes (or the default Steve skin when nothing is stored).
        return await handleGetSkin(cleanNickname, env);
      }

      return errorResponse(404, "not_found", "Endpoint not found.", origin);
    } catch (error) {
      // Last-resort guard: the worker must never crash a client request.
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`skins-worker: unhandled error: ${reason}`);
      return errorResponse(500, "internal_error", "Unexpected server error.", origin);
    }
  },
};
