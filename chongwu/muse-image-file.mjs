import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function museImageType(header) {
  if (header.length >= 24 && header.subarray(0, 8).equals(pngSignature) && header.toString('ascii', 12, 16) === 'IHDR' &&
      header.readUInt32BE(16) && header.readUInt32BE(20)) return 'image/png';
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return 'image/jpeg';
  if (header.length >= 16 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP' &&
      /^VP8[ LX]$/.test(header.toString('ascii', 12, 16))) return 'image/webp';
}

export async function readMuseImageFile(path, excludedDigests = []) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size < 24) return;
    const head = Buffer.alloc(24);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const type = museImageType(head.subarray(0, bytesRead));
    if (!type) return;
    if (type === 'image/webp') {
      if (head.readUInt32LE(4) + 8 !== size) return;
    } else {
      const tail = Buffer.alloc(type === 'image/png' ? 12 : 2);
      const footer = await file.read(tail, 0, tail.length, size - tail.length);
      if (footer.bytesRead !== tail.length) return;
      const complete = type === 'image/png' ? tail.readUInt32BE(0) === 0 && tail.toString('ascii', 4, 8) === 'IEND'
        : tail[0] === 255 && tail[1] === 217;
      if (!complete) return;
    }
    if (excludedDigests.length) {
      const digest = createHash('sha256');
      for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) digest.update(chunk);
      if (excludedDigests.includes(digest.digest('hex'))) return;
    }
    return { type, size };
  } finally { await file.close(); }
}
