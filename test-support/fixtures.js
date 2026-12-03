import { deflateSync, crc32 } from 'node:zlib';
import { randomFillSync } from 'node:crypto';
function pixels(w, h, noise) {
  const data = Buffer.alloc((w * 3 + 1) * h);
  if (noise)
    for (let y = 0; y < h; y++) randomFillSync(data, y * (w * 3 + 1) + 1, w * 3);
  return data;
}
// `noise`: random pixels, so the file is as large as a real generated picture.
export function testPNG(w = 16, h = 9, noise = false) {
  const chunk = (type, data) => {
    const name = Buffer.from(type),
      length = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
    return Buffer.concat([length, name, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels(w, h, noise))),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
