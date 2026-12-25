import { describe, expect, it } from 'vitest';
import { unzlibSync } from 'fflate';
import { toHalf, writeEXR } from '../src/core/export/exr';
import { encodeTexture, GROUP_TEXTURE, TEXTURE_KINDS, textureMaps, textureSpec, type TextureMaps } from '../src/core/export/textures';
import { writeMTL, writeOBJ } from '../src/core/export/obj';
import { composePreset, MATERIALS } from '../src/core/presets/presets';
import { buildChipGrid } from '../src/core/geometry/chip';
import { GROUP_NAMES, gridToMesh } from '../src/core/geometry/mesh';
import { DEFAULT_PARAMS, PREVIEW_QUALITY } from '../src/core/params';
import { IDENTITY } from '../src/core/export/transform';

const fromHalf = (h: number) => {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  return e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15);
};

/** Relecture minimale d'un EXR écrit par `writeEXR` (demi-flottants, ZIP par 16 lignes). */
function readEXR(file: Uint8Array): { width: number; height: number; channels: Record<string, Float32Array> } {
  const d = new DataView(file.buffer, file.byteOffset, file.byteLength);
  expect(d.getUint32(0, true)).toBe(20000630);
  let o = 8;
  const str = () => {
    let s = '';
    while (file[o] !== 0) s += String.fromCharCode(file[o++]);
    o++;
    return s;
  };
  const names: string[] = [];
  let width = 0;
  let height = 0;
  for (let name = str(); name !== ''; name = str()) {
    str();
    const size = d.getUint32(o, true);
    o += 4;
    const next = o + size;
    if (name === 'channels') {
      for (let c = str(); c !== ''; c = str()) {
        names.push(c);
        expect(d.getUint32(o, true)).toBe(1);
        o += 16;
      }
    }
    if (name === 'compression') expect(file[o]).toBe(3);
    if (name === 'dataWindow') {
      width = d.getInt32(o + 8, true) + 1;
      height = d.getInt32(o + 12, true) + 1;
    }
    o = next;
  }
  const channels = Object.fromEntries(names.map((n) => [n, new Float32Array(width * height)]));
  const blocks = Math.ceil(height / 16);
  for (let b = 0; b < blocks; b++) {
    const p = Number(d.getBigUint64(o + 8 * b, true));
    const y0 = d.getInt32(p, true);
    const size = d.getInt32(p + 4, true);
    const rows = Math.min(16, height - y0);
    const raw = rows * width * 2 * names.length;
    let bytes = file.subarray(p + 8, p + 8 + size);
    if (size < raw) {
      const t = unzlibSync(bytes);
      for (let i = 1; i < t.length; i++) t[i] = t[i] + t[i - 1] - 128;
      const half = t.length / 2;
      bytes = new Uint8Array(t.length);
      for (let i = 0; i < half; i++) {
        bytes[2 * i] = t[i];
        bytes[2 * i + 1] = t[half + i];
      }
    }
    expect(bytes.length).toBe(raw);
    let k = 0;
    for (let y = y0; y < y0 + rows; y++)
      for (const n of names) for (let x = 0; x < width; x++, k += 2) channels[n][y * width + x] = fromHalf(bytes[k] | (bytes[k + 1] << 8));
  }
  return { width, height, channels };
}

const steel = composePreset({ material: 'acier', process: 'tournage', form: '5.2' });
const finish = MATERIALS[0].finish;

describe('écriture EXR', () => {
  it('convertit en demi-flottants, au plus proche', () => {
    for (const v of [0, 2 ** -24, 1e-5, 0.1, 0.5, 0.7071, 1, 3.25, 1000]) expect(Math.abs(fromHalf(toHalf(v)) - v)).toBeLessThanOrEqual(Math.max(2 ** -25, v * 2 ** -11));
    expect(toHalf(1)).toBe(0x3c00);
    expect(toHalf(-1)).toBe(0);
    expect(fromHalf(toHalf(1e9))).toBe(65504);
  });

  it('restitue chaque canal à l’identique, y compris un bloc incompressible et un dernier bloc partiel', () => {
    const W = 33;
    const H = 21;
    let s = 1;
    const noise = Uint16Array.from({ length: W * H }, () => (s = (s * 48271) % 2147483647) % 0x3c00);
    const ramp = Uint16Array.from({ length: W * H }, (_, k) => toHalf(k / (W * H)));
    const img = readEXR(writeEXR(W, H, [{ name: 'R', data: noise }, { name: 'G', data: ramp }]));
    expect([img.width, img.height]).toEqual([W, H]);
    for (let k = 0; k < W * H; k++) {
      expect(img.channels.R[k]).toBe(Math.fround(fromHalf(noise[k])));
      expect(img.channels.G[k]).toBe(Math.fround(fromHalf(ramp[k])));
    }
  });
});

describe('textures de relief et de rugosité', () => {
  /** Écart moyen entre deux colonnes (ou lignes) voisines, au raccord et à l'intérieur. */
  const seam = (m: TextureMaps, axis: 'u' | 'v') => {
    const [n, len] = axis === 'u' ? [m.width, m.height] : [m.height, m.width];
    const at = (i: number, k: number) => m.relief[axis === 'u' ? k * m.width + i : i * m.width + k];
    const step = (i: number) => {
      let sum = 0;
      for (let k = 0; k < len; k++) sum += Math.abs(at(i, k) - at((i + 1) % n, k));
      return sum / len;
    };
    let inner = 0;
    for (let i = 0; i < n - 1; i++) inner = Math.max(inner, step(i));
    return { edge: step(n - 1), inner };
  };

  it('se raccordent sur les quatre côtés', () => {
    for (const kind of TEXTURE_KINDS) {
      const m = textureMaps(kind, textureSpec(steel, finish, 2, 512));
      for (const axis of ['u', 'v'] as const) {
        const s = seam(m, axis);
        expect(s.edge, `${kind} ${axis}`).toBeLessThanOrEqual(1.1 * s.inner);
      }
    }
  });

  it('sont finies et bornées pour toute matière et toute échelle, et identiques d’un export à l’autre', () => {
    for (const mat of MATERIALS)
      for (const mm of [0.01, 0.5, 5, 100]) {
        const p = composePreset({ material: mat.id, process: 'tournage', form: '5.2' });
        for (const kind of TEXTURE_KINDS) {
          const m = textureMaps(kind, textureSpec(p, mat.finish, mm, 128));
          expect(m.relief.every(Number.isFinite), `${mat.id} ${kind} ${mm}`).toBe(true);
          expect(m.roughness.every((r) => r >= 0.04 && r <= 1), `${mat.id} ${kind} ${mm}`).toBe(true);
        }
      }
    const again = () => textureMaps('coupe', textureSpec(steel, finish, 2, 256)).relief;
    expect(again()).toEqual(again());
  });

  it('relief : une pente connue donne la normale attendue, dans le bon sens', () => {
    // Rampe douce sinusoïdale le long de V : pente maximale en v = 0, montante.
    const n = 64;
    const mm = 1;
    const amp = 20;
    const relief = new Float32Array(n * n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) relief[y * n + x] = amp * Math.sin((2 * Math.PI * y) / n);
    const img = readEXR(encodeTexture({ width: n, height: n, relief, roughness: new Float32Array(n * n).fill(0.3) }, mm).relief);
    const slope = (2 * Math.PI * amp) / (1000 * mm);
    const ny = -slope / Math.hypot(1, slope);
    // v = 0 : dernière ligne de l'image.
    const k = (n - 1) * n + 5;
    expect(2 * img.channels.G[k] - 1).toBeCloseTo(ny, 2);
    expect(2 * img.channels.R[k] - 1).toBeCloseTo(0, 3);
    expect(2 * img.channels.B[k] - 1).toBeCloseTo(Math.sqrt(1 - ny * ny), 2);
  });
});

describe('matériaux de l’OBJ', () => {
  it('le MTL référence les textures de chaque groupe, et reste neutre sans aspect', () => {
    const mtl = writeMTL([], false, { finish, textureDir: 'x_textures' });
    for (const g of GROUP_NAMES) {
      const block = mtl.split(`newmtl ${g}\n`)[1].split('newmtl')[0];
      expect(block).toContain(`map_Bump -bm 1 x_textures/${GROUP_TEXTURE[g]}_relief.exr\n`);
      expect(block).toContain(`map_Pr x_textures/${GROUP_TEXTURE[g]}_rugosite.exr\n`);
      expect(block).toContain('Pm 1\n');
    }
    expect(writeMTL([], false, { finish, textureDir: null })).not.toContain('map_');
    expect(writeMTL()).not.toMatch(/map_|Pm |Pr /);
  });

  it('décale les UV d’un copeau à l’autre sans toucher à leur échelle', () => {
    const mesh = gridToMesh(buildChipGrid({ ...DEFAULT_PARAMS, length: 6 }, 5, PREVIEW_QUALITY));
    const read = (uvShift: boolean) => {
      const items = [0, 1].map((i) => ({ name: `c${i}`, mesh, transform: IDENTITY }));
      const txt = new TextDecoder().decode(writeOBJ(items, { unit: 'mm', uvMode: 'reel', uvScaleMM: 5, mtlName: 'x.mtl', uvShift }));
      const vt = txt.split('\n').filter((l) => l.startsWith('vt ')).map((l) => l.split(' ').slice(1).map(Number));
      return [vt.slice(0, vt.length / 2), vt.slice(vt.length / 2)];
    };
    const [a, b] = read(true);
    const [c, d] = read(false);
    expect(d).toEqual(c);
    expect(a).toEqual(c);
    const du = b[0][0] - a[0][0];
    const dv = b[0][1] - a[0][1];
    expect(Math.hypot(du, dv)).toBeGreaterThan(0.1);
    for (let k = 0; k < a.length; k += 97) {
      expect(b[k][0] - a[k][0]).toBeCloseTo(du, 5);
      expect(b[k][1] - a[k][1]).toBeCloseTo(dv, 5);
    }
  });
});
