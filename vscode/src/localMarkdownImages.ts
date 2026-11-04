import path from 'node:path';
import { constants } from 'node:fs';
import { open, realpath, stat as fileStat } from 'node:fs/promises';

export const MAX_MARKDOWN_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 64_000_000;
const MAX_SIDE = 32768;
export interface LoadMarkdownImageMessage {
  readonly type: 'loadMarkdownImage';
  readonly requestId: string;
  readonly path: string;
}
export interface MarkdownImage {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  readonly data: string;
}
function localPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && !/[\u0000-\u001f\u007f\\]/u.test(value) && !value.startsWith('//')
    && !/^[a-z][a-z\d+.-]*:/i.test(value);
}
export function isLoadMarkdownImageMessage(value: unknown): value is LoadMarkdownImageMessage {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === 3 && Reflect.get(value, 'type') === 'loadMarkdownImage'
    && typeof Reflect.get(value, 'requestId') === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(Reflect.get(value, 'requestId'))
    && localPath(Reflect.get(value, 'path'));
}
function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function dimensions(width: number, height: number): void {
  if (width <= 0 || height <= 0 || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) throw new Error('Invalid image');
}
/** Parses bounded raster headers, never SVG or browser-sniffed content. */
function mediaType(bytes: Buffer, extension: string): MarkdownImage['mediaType'] {
  if (extension === '.png' && bytes.length >= 33
    && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    const depth = bytes[24]; const color = bytes[25];
    const depths: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
    if (!depths[color]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) throw new Error('Invalid image');
    dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    // Require a complete chunk stream ending at IEND, with actual image data.
    let offset = 8; let data = false;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset); const kind = bytes.toString('ascii', offset + 4, offset + 8);
      if (length > bytes.length - offset - 12) break;
      if (kind === 'IDAT' && length > 0) data = true;
      offset += length + 12;
      if (kind === 'IEND' && length === 0 && offset === bytes.length && data) return 'image/png';
    }
  }
  if (extension === '.gif' && bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) && bytes[bytes.length - 1] === 0x3b) {
    dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
    return 'image/gif';
  }
  if (extension === '.webp' && bytes.length >= 25 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const kind = bytes.toString('ascii', 12, 16); const length = bytes.readUInt32LE(16);
    if (length > bytes.length - 20) throw new Error('Invalid image');
    if (kind === 'VP8X' && length === 10) {
      dimensions(1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
      let offset = 30; let imageData = false;
      while (offset + 8 <= bytes.length) {
        const chunk = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        if (size > bytes.length - offset - 8) throw new Error('Invalid image');
        if ((chunk === 'VP8 ' && size >= 10) || (chunk === 'VP8L' && size >= 5) || (chunk === 'ANMF' && size > 16)) imageData = true;
        offset += 8 + size + (size & 1);
      }
      if (offset === bytes.length && imageData) return 'image/webp';
      throw new Error('Invalid image');
    }
    if (kind === 'VP8 ' && length >= 10 && bytes.subarray(23, 26).equals(Buffer.from([0x9d, 1, 0x2a]))) {
      dimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff); return 'image/webp';
    }
    if (kind === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1); return 'image/webp';
    }
  }
  if (['.jpg', '.jpeg'].includes(extension) && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8
    && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 0xff) break;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (length < 8 || length !== 8 + 3 * bytes[offset + 7]!) break;
        dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)); return 'image/jpeg';
      }
      offset += length;
    }
  }
  throw new Error('Invalid image');
}
/** Reads only bounded regular raster files within the canonical Session cwd. */
export async function readSessionMarkdownImage(cwd: string | undefined, file: string): Promise<MarkdownImage> {
  if (!localPath(cwd) || !path.isAbsolute(cwd) || !localPath(file)) throw new Error('Image unavailable');
  const extension = path.extname(file).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(extension)) throw new Error('Image unavailable');
  const candidate = path.resolve(cwd, file);
  if (!inside(path.resolve(cwd), candidate)) throw new Error('Image unavailable');
  const root = await realpath(cwd);
  const canonical = await realpath(candidate);
  if (!inside(root, canonical)) throw new Error('Image unavailable');
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MARKDOWN_IMAGE_BYTES) throw new Error('Image unavailable');
    if (await realpath(cwd) !== root || await realpath(candidate) !== canonical) throw new Error('Image unavailable');
    const named = await fileStat(canonical);
    if (named.dev !== stat.dev || named.ino !== stat.ino) throw new Error('Image unavailable');
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = await handle.read(bytes, count, bytes.length - count, count);
      if (read.bytesRead === 0) break;
      count += read.bytesRead;
    }
    const after = await handle.stat();
    if (count !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
      || await realpath(cwd) !== root || await realpath(candidate) !== canonical) throw new Error('Image unavailable');
    const content = bytes.subarray(0, count);
    return { mediaType: mediaType(content, extension), data: content.toString('base64') };
  } finally { await handle.close(); }
}
