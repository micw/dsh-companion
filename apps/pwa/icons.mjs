import { deflateSync } from 'node:zlib';
function crc32(bytes) { let crc = 0xffffffff; for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const name = Buffer.from(type), result = Buffer.alloc(12 + data.length); result.writeUInt32BE(data.length); name.copy(result,4); data.copy(result,8); result.writeUInt32BE(crc32(Buffer.concat([name,data])),8+data.length); return result; }
/** Deterministic RGB PNG matching the existing chat-bubble brand, no image library. */
export function iconPNG(size) {
  const rows = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x * 192 / size, v = y * 192 / size;
    const frame = u >= 40 && u <= 152 && v >= 48 && v <= 124 && (u <= 46 || u >= 146 || v <= 54 || v >= 118);
    const tail = v >= 118 && v <= 152 && u >= 54 && u <= 92 && (u <= 66 || Math.abs(u + v - 212) < 6);
    const text = u >= 64 && ((u <= 128 && Math.abs(v-76) <= 5) || (u <= 104 && Math.abs(v-96) <= 5));
    const color = text ? [164,214,255] : frame || tail ? [233,239,246] : [22,35,52];
    const offset = y * (size * 3 + 1) + 1 + x * 3; rows.set(color,offset);
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size,4); header[8]=8; header[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}
