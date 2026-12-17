import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = resolve(__dirname, '..', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const idat = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function signedDistRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - radius;
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq)) : 0;
  const projX = ax + t * vx;
  const projY = ay + t * vy;
  return Math.hypot(px - projX, py - projY);
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const s1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const s2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const s3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = s1 < 0 || s2 < 0 || s3 < 0;
  const hasPos = s1 > 0 || s2 > 0 || s3 > 0;
  return !(hasNeg && hasPos);
}

function signedDistTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = pointToSegmentDist(px, py, ax, ay, bx, by);
  const d2 = pointToSegmentDist(px, py, bx, by, cx, cy);
  const d3 = pointToSegmentDist(px, py, cx, cy, ax, ay);
  const d = Math.min(d1, d2, d3);
  return pointInTriangle(px, py, ax, ay, bx, by, cx, cy) ? -d : d;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = size * 0.44;
  const corner = size * 0.22;
  const center = size * 0.5;

  // Play triangle vertices shifted slightly right for optical centering
  const ax = size * 0.37;
  const ay = size * 0.29;
  const bx = size * 0.37;
  const by = size * 0.71;
  const cx = size * 0.72;
  const cy = size * 0.50;
  const triCorner = size * 0.035;

  const aa = 1.0 / Math.max(1, size * 0.03);
  const samples = 4; // 4x4 supersampling

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;

          const boxDist = signedDistRoundedBox(px, py, center, center, half, half, corner);
          const bgAlpha = Math.max(0, Math.min(1, 0.5 - boxDist * (size >= 32 ? 1.2 : 1.0)));

          if (bgAlpha <= 0.001) continue;

          // Deep indigo gradient background
          const gradT = Math.max(0, Math.min(1, (px + py) / (2 * size)));
          let r = lerp(17, 36, gradT);
          let g = lerp(21, 29, gradT);
          let b = lerp(46, 78, gradT);

          // Subtle inner border highlight
          if (boxDist > -size * 0.045 && boxDist < 0) {
            r = lerp(r, 99, 0.35);
            g = lerp(g, 102, 0.35);
            b = lerp(b, 241, 0.45);
          }

          // Rounded play triangle
          const triDist = signedDistTriangle(px, py, ax, ay, bx, by, cx, cy) - triCorner;
          const triAlpha = Math.max(0, Math.min(1, 0.5 - triDist * (size >= 32 ? 1.2 : 0.9 + aa * 0)));

          if (triAlpha > 0) {
            const triT = Math.max(0, Math.min(1, (px - ax) / (cx - ax)));
            const tr = lerp(56, 168, triT);   // cyan -> violet
            const tg = lerp(189, 85, triT);
            const tb = lerp(248, 247, triT);
            r = lerp(r, tr, triAlpha);
            g = lerp(g, tg, triAlpha);
            b = lerp(b, tb, triAlpha);
          }

          accR += r * bgAlpha;
          accG += g * bgAlpha;
          accB += b * bgAlpha;
          accA += bgAlpha;
        }
      }

      const n = samples * samples;
      const idx = (y * size + x) * 4;
      const outA = accA / n;
      if (outA > 0.001) {
        rgba[idx] = Math.round(Math.min(255, accR / accA));
        rgba[idx + 1] = Math.round(Math.min(255, accG / accA));
        rgba[idx + 2] = Math.round(Math.min(255, accB / accA));
        rgba[idx + 3] = Math.round(Math.min(255, outA * 255));
      }
    }
  }

  return encodePngRgba(size, size, rgba);
}

mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  const outPath = resolve(iconsDir, `icon${size}.png`);
  writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
