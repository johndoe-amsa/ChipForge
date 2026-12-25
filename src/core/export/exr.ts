import { zlibSync } from 'fflate';

/**
 * Écrivain OpenEXR minimal : image à lignes, demi-flottants (16 bits), compression ZIP.
 *
 * Pourquoi EXR et non PNG : l'import OBJ de Blender lit tout PNG comme une couleur sRGB, ce qui
 * fausse les cartes de relief et de rugosité (la surface plane s'incline). Une image EXR est
 * linéaire par définition : ses valeurs sont utilisées telles quelles, sans réglage à faire.
 */

const HALF = new Float32Array(1);
const HALF_BITS = new Uint32Array(HALF.buffer);

/** Conversion d'une valeur de [0, 65504) en demi-flottant (arrondi au plus proche). */
export function toHalf(v: number): number {
  if (!(v > 0)) return 0;
  HALF[0] = Math.min(v, 65504);
  const b = HALF_BITS[0];
  const e = ((b >>> 23) & 0xff) - 112;
  const m = b & 0x7fffff;
  if (e <= 0) return e < -10 ? 0 : ((m | 0x800000) + (1 << (13 - e))) >>> (14 - e);
  return Math.min(0x7bff, ((e << 10) | (m >>> 13)) + ((m >>> 12) & 1));
}

export interface ExrChannel {
  /** Nom du canal (R, G, B, ou Y pour une image en niveaux de gris). */
  name: string;
  /** Demi-flottants, ligne du haut en premier. */
  data: Uint16Array;
}

const LINES = 16;

export function writeEXR(width: number, height: number, channels: ExrChannel[]): Uint8Array {
  const chans = [...channels].sort((a, b) => (a.name < b.name ? -1 : 1));
  const head: number[] = [];
  const u32 = (v: number) => head.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255);
  const str = (s: string) => {
    for (let i = 0; i < s.length; i++) head.push(s.charCodeAt(i));
    head.push(0);
  };
  const f32 = (v: number) => {
    HALF[0] = v;
    u32(HALF_BITS[0]);
  };
  const attr = (name: string, type: string, size: number) => {
    str(name);
    str(type);
    u32(size);
  };
  u32(20000630);
  u32(2);
  attr('channels', 'chlist', chans.reduce((a, c) => a + c.name.length + 17, 1));
  for (const c of chans) {
    str(c.name);
    u32(1); // demi-flottant
    u32(0);
    u32(1);
    u32(1);
  }
  head.push(0);
  attr('compression', 'compression', 1);
  head.push(3); // ZIP, blocs de 16 lignes
  for (const w of ['dataWindow', 'displayWindow']) {
    attr(w, 'box2i', 16);
    u32(0);
    u32(0);
    u32(width - 1);
    u32(height - 1);
  }
  attr('lineOrder', 'lineOrder', 1);
  head.push(0);
  attr('pixelAspectRatio', 'float', 4);
  f32(1);
  attr('screenWindowCenter', 'v2f', 8);
  f32(0);
  f32(0);
  attr('screenWindowWidth', 'float', 4);
  f32(1);
  head.push(0);

  const blocks: Uint8Array[] = [];
  for (let y0 = 0; y0 < height; y0 += LINES) {
    const n = Math.min(LINES, height - y0);
    const size = n * width * 2 * chans.length;
    // Octets faibles puis octets forts, chacun en différences : compression bien meilleure.
    const split = new Uint8Array(size);
    const half = size >> 1;
    let k = 0;
    for (let y = y0; y < y0 + n; y++) {
      for (const c of chans) {
        const o = y * width;
        for (let x = 0; x < width; x++, k++) {
          const v = c.data[o + x];
          split[k] = v & 255;
          split[half + k] = v >>> 8;
        }
      }
    }
    for (let i = size - 1; i > 0; i--) split[i] = split[i] - split[i - 1] + 128;
    const z = zlibSync(split, { level: 1 });
    if (z.length < size) blocks.push(z);
    else {
      // Bloc incompressible : stocké brut, comme le prévoit le format.
      const raw = new Uint8Array(size);
      k = 0;
      for (let y = y0; y < y0 + n; y++)
        for (const c of chans)
          for (let x = 0; x < width; x++) {
            const v = c.data[y * width + x];
            raw[k++] = v & 255;
            raw[k++] = v >>> 8;
          }
      blocks.push(raw);
    }
  }

  let offset = head.length + 8 * blocks.length;
  const out = new Uint8Array(blocks.reduce((a, b) => a + b.length + 8, offset));
  const view = new DataView(out.buffer);
  out.set(head, 0);
  blocks.forEach((b, i) => {
    view.setUint32(head.length + 8 * i, offset, true);
    view.setInt32(offset, i * LINES, true);
    view.setInt32(offset + 4, b.length, true);
    out.set(b, offset + 8);
    offset += b.length + 8;
  });
  return out;
}
