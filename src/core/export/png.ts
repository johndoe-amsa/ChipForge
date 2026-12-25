import { zlibSync } from 'fflate';

/**
 * Écrivain PNG minimal : RVB, 8 ou 16 bits par canal. Sert aux textures du GLB, format qui
 * n'accepte que PNG et JPEG et qui, contrairement à l'OBJ, déclare les cartes de relief et de
 * rugosité comme des données et non comme des couleurs.
 */

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** `channels` : R, V, B, ligne du haut en premier, valeurs entières sur `depth` bits. */
export function writePNG(width: number, height: number, depth: 8 | 16, channels: readonly [Uint16Array, Uint16Array, Uint16Array]): Uint8Array {
  const bpp = (3 * depth) / 8;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const line = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const o = y * width;
    let k = 0;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        const v = channels[c][o + x];
        if (depth === 16) line[k++] = v >>> 8;
        line[k++] = v & 255;
      }
    }
    // Filtre « Sub » : différence avec le pixel de gauche.
    const r = y * (stride + 1);
    raw[r] = 1;
    for (let i = 0; i < stride; i++) raw[r + 1 + i] = line[i] - (i >= bpp ? line[i - bpp] : 0);
  }
  const head = new Uint8Array(13);
  const view = new DataView(head.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  head[8] = depth;
  head[9] = 2; // RVB
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', head), chunk('IDAT', zlibSync(raw, { level: 1 })), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
