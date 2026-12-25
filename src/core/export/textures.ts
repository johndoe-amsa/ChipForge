import type { ChipParams } from '../params';
import { Rng } from '../rng';
import { toHalf, writeEXR } from './exr';
import { writePNG } from './png';

/**
 * Textures de relief et de rugosité des copeaux, calculées (aucune image embarquée).
 *
 * Elles portent ce qui est trop fin pour le maillage : micro-stries et rayures de la face de coupe,
 * micro-lamelles et grain de la face libre, cupules de rupture des bords. Chaque image couvre une
 * unité UV, soit `sizeMM` millimètres, et se raccorde sur ses quatre côtés. Axe U : le long de la
 * fibre ; axe V : en travers.
 */

/** Aspect d'une matière au rendu (valeurs du modèle PBR métal / rugosité). */
export interface SurfaceFinish {
  metallic: number;
  /** Couleur de base (réflectance du métal nu, linéaire 0–1). */
  color: [number, number, number];
  /** Rugosité moyenne : face de coupe (laminée contre l'outil), face libre, bords et ruptures. */
  coupe: number;
  libre: number;
  rupture: number;
}

/** Côté des images (pixels) : environ 2,5 µm par pixel pour 5 mm couverts. */
export const TEXTURE_SIZE = 2048;
export type TextureKind = 'coupe' | 'libre' | 'rupture';
export const TEXTURE_KINDS: readonly TextureKind[] = ['coupe', 'libre', 'rupture'];

/** Texture utilisée par chaque groupe de faces (ordre GROUP_NAMES). */
export const GROUP_TEXTURE: Record<string, TextureKind> = {
  face_coupe: 'coupe',
  face_libre: 'libre',
  flancs: 'rupture',
  extremites: 'rupture',
};

export interface TextureSpec {
  /** Taille couverte par l'image (mm). */
  sizeMM: number;
  /** Côté de l'image (pixels, puissance de deux). */
  size: number;
  finish: SurfaceFinish;
  /** Micro-stries (µm). */
  striation: number;
  /** Micro-lamelles : fréquence (/mm) et hauteur (µm). */
  lamellaFreq: number;
  lamellaAmp: number;
  /** Grain (µm). */
  grain: number;
}

/** Relief fin déduit des réglages du copeau : il prolonge les reliefs du maillage. */
export function textureSpec(p: ChipParams, finish: SurfaceFinish, sizeMM: number, size = TEXTURE_SIZE): TextureSpec {
  const freq = Math.min(70, Math.max(18, 3.1 * p.lamellaFreq));
  // Moins de 4 pixels par lamelle : elles ne seraient plus que du bruit de repliement.
  const lamellae = p.lamellaAmp > 0 && freq * sizeMM <= size / 4;
  return {
    sizeMM,
    size,
    finish,
    striation: 0.12 + 0.3 * Math.min(4, p.striationAmp),
    lamellaFreq: lamellae ? freq : 0,
    lamellaAmp: lamellae ? Math.min(2.4, 0.35 + 0.17 * p.lamellaAmp) : 0,
    grain: 0.15 + 0.3 * Math.min(6, p.microNoise),
  };
}

export interface TextureMaps {
  width: number;
  height: number;
  /** Relief (µm) et rugosité (0–1), ligne v = 0 en premier. */
  relief: Float32Array;
  roughness: Float32Array;
}

const cellsFor = (sizeMM: number, um: number) => Math.max(1, Math.round((1000 * sizeMM) / um));

/** Ajoute un bruit de gradient périodique de cu × cv mailles, multiplié par `amp`. */
function addNoise(out: Float32Array, W: number, H: number, cu: number, cv: number, amp: number, rng: Rng): void {
  // Mailles plus petites que deux pixels : rien de représentable.
  if (amp === 0 || cu > W / 2 || cv > H / 2) return;
  const gx = new Float32Array(cu * cv);
  const gy = new Float32Array(cu * cv);
  for (let k = 0; k < gx.length; k++) {
    const a = rng.next() * 2 * Math.PI;
    gx[k] = Math.cos(a);
    gy[k] = Math.sin(a);
  }
  const i0 = new Uint32Array(W);
  const i1 = new Uint32Array(W);
  const fx = new Float32Array(W);
  const sx = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const u = ((x + 0.5) / W) * cu;
    const i = Math.floor(u);
    const f = u - i;
    i0[x] = i % cu;
    i1[x] = (i + 1) % cu;
    fx[x] = f;
    sx[x] = f * f * f * (f * (f * 6 - 15) + 10);
  }
  const k = amp * 1.5;
  for (let y = 0; y < H; y++) {
    const v = ((y + 0.5) / H) * cv;
    const j = Math.floor(v);
    const fy = v - j;
    const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const r0 = (j % cv) * cu;
    const r1 = ((j + 1) % cv) * cu;
    const o = y * W;
    for (let x = 0; x < W; x++) {
      const f = fx[x];
      const a = r0 + i0[x];
      const b = r0 + i1[x];
      const c = r1 + i0[x];
      const d = r1 + i1[x];
      const t = sx[x];
      const n0 = gx[a] * f + gy[a] * fy;
      const n1 = gx[b] * (f - 1) + gy[b] * fy;
      const n2 = gx[c] * f + gy[c] * (fy - 1);
      const n3 = gx[d] * (f - 1) + gy[d] * (fy - 1);
      const lo = n0 + (n1 - n0) * t;
      const hi = n2 + (n3 - n2) * t;
      out[o + x] += k * (lo + (hi - lo) * sy);
    }
  }
}

const field = (W: number, H: number) => new Float32Array(W * H);

/** Face de coupe : poli directionnel, micro-stries, rayures isolées et dépôts étirés. */
function rakeMaps(s: TextureSpec): TextureMaps {
  const H = s.size;
  const W = s.size / 2;
  const T = s.sizeMM;
  const rng = new Rng(0x51a7e);
  const relief = field(W, H);
  const rough = field(W, H).fill(s.finish.coupe);
  const a = s.striation;
  for (const [across, along, amp] of [
    [90, 5000, 0.5],
    [38, 3400, 0.36],
    [17, 2300, 0.2],
    [8, 1200, 0.1],
  ])
    addNoise(relief, W, H, cellsFor(T, along), cellsFor(T, across), a * amp, rng);
  // Traînées plus ou moins mates.
  addNoise(rough, W, H, cellsFor(T, 2500), cellsFor(T, 140), 0.35 * s.finish.coupe, rng);
  addNoise(rough, W, H, cellsFor(T, 900), cellsFor(T, 24), 0.2 * s.finish.coupe, rng);
  // Dépôts d'arête rapportée, écrasés et étirés dans le sens de l'écoulement.
  const patch = field(W, H);
  addNoise(patch, W, H, cellsFor(T, 520), cellsFor(T, 75), 1, rng);
  const grit = field(W, H);
  addNoise(grit, W, H, cellsFor(T, 34), cellsFor(T, 13), 1, rng);
  for (let k = 0; k < patch.length; k++) {
    const e = Math.max(0, patch[k] - 0.5);
    if (e === 0) continue;
    const w = Math.min(1, 3.5 * e);
    relief[k] += w * (0.5 * a + 0.9 * a * grit[k]);
    rough[k] += w * (0.08 + 0.07 * grit[k]);
  }
  // Rayures : longues, presque parallèles à la fibre, de profondeurs très inégales.
  const px = (1000 * T) / H;
  const count = Math.round(26 * T * T);
  for (let c = 0; c < count; c++) {
    const v0 = rng.next() * H;
    const u0 = rng.next() * W;
    const len = Math.min(0.9 * W, ((0.15 + 2.2 * Math.pow(rng.next(), 2)) / T) * W);
    const slope = (rng.next() - 0.5) * 0.03 * (H / W);
    const half = Math.max(0.8, (1.5 + 4.5 * rng.next()) / px);
    const depth = a * (0.4 + 2.2 * Math.pow(rng.next(), 3));
    for (let q = 0; q < len; q++) {
      const fade = Math.min(1, q / 12, (len - q) / 30);
      const vc = v0 + slope * q;
      const x = Math.floor(u0 + q) % W;
      for (let d = -Math.ceil(half * 1.8); d <= Math.ceil(half * 1.8); d++) {
        const yi = Math.round(vc) + d;
        const t = Math.abs(yi - vc) / half;
        // Sillon et léger bourrelet de matière refoulée de chaque côté.
        const prof = t < 1 ? -(1 - t * t) : t < 1.8 ? 0.35 * Math.sin((Math.PI * (t - 1)) / 0.8) : 0;
        const o = (((yi % H) + H) % H) * W + x;
        relief[o] += fade * depth * prof;
        if (t < 1) rough[o] += 0.05 * fade;
      }
    }
  }
  return { width: W, height: H, relief, roughness: rough };
}

/** Face libre : micro-lamelles de cisaillement entre les lamelles du maillage, et grain. */
function freeMaps(s: TextureSpec): TextureMaps {
  const W = s.size;
  const H = s.size;
  const T = s.sizeMM;
  const rng = new Rng(0x7b3c1);
  const relief = field(W, H);
  const rough = field(W, H).fill(s.finish.libre);
  const metal = s.lamellaAmp > 0 ? 1 : 0.45;
  addNoise(rough, W, H, cellsFor(T, 600), cellsFor(T, 420), 0.16 * s.finish.libre, rng);
  if (s.lamellaAmp > 0) {
    // Phase des lamelles : nombre entier de périodes, tracé dévié par un bruit périodique.
    const n = Math.max(1, Math.round(s.lamellaFreq * T));
    const warp = field(W, H);
    const um = 1000 / s.lamellaFreq;
    addNoise(warp, W, H, cellsFor(T, 9 * um), cellsFor(T, 210), 1.7, rng);
    addNoise(warp, W, H, cellsFor(T, 3.2 * um), cellsFor(T, 75), 0.55, rng);
    addNoise(warp, W, H, cellsFor(T, 1.6 * um), cellsFor(T, 22), 0.16, rng);
    const strength = field(W, H);
    addNoise(strength, W, H, cellsFor(T, 2.3 * um), cellsFor(T, 130), 0.95, rng);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = y * W + x;
        const u = ((x + 0.5) / W) * n + warp[o];
        const fr = u - Math.floor(u);
        const t = fr < 0.64 ? fr / 0.64 - 1 : (fr - 0.64) / 0.36;
        const prof = 1 - t * t;
        const h = Math.min(1.5, Math.max(0.08, 0.72 + strength[o]));
        relief[o] += s.lamellaAmp * h * prof;
        // Fond des sillons plus mat, sommets légèrement polis.
        rough[o] += s.finish.libre * 0.34 * h * (0.45 - prof);
      }
    }
  }
  const g = s.grain * metal;
  addNoise(relief, W, H, cellsFor(T, 46), cellsFor(T, 46), 0.9 * g, rng);
  addNoise(relief, W, H, cellsFor(T, 19), cellsFor(T, 19), 0.5 * g, rng);
  addNoise(relief, W, H, cellsFor(T, 9), cellsFor(T, 9), 0.24 * g, rng);
  addNoise(rough, W, H, cellsFor(T, 28), cellsFor(T, 28), 0.12 * s.finish.libre, rng);
  return { width: W, height: H, relief, roughness: rough };
}

/** Bords et ruptures : cupules d'arrachement ductile, grain grossier. */
function fractureMaps(s: TextureSpec): TextureMaps {
  const W = s.size / 2;
  const H = s.size / 2;
  const T = s.sizeMM;
  const rng = new Rng(0x2d9f7);
  const relief = field(W, H);
  const rough = field(W, H).fill(s.finish.rupture);
  const g = 0.5 + s.grain;
  const n = Math.min(cellsFor(T, 24), Math.floor(W / 4));
  const cx = new Float32Array(n * n);
  const cy = new Float32Array(n * n);
  for (let k = 0; k < cx.length; k++) {
    cx[k] = rng.next();
    cy[k] = rng.next();
  }
  for (let y = 0; y < H; y++) {
    const v = ((y + 0.5) / H) * n;
    const j = Math.floor(v);
    for (let x = 0; x < W; x++) {
      const u = ((x + 0.5) / W) * n;
      const i = Math.floor(u);
      let best = 9;
      for (let dj = -1; dj <= 1; dj++) {
        const row = ((j + dj + n) % n) * n;
        for (let di = -1; di <= 1; di++) {
          const c = row + ((i + di + n) % n);
          const du = i + di + cx[c] - u;
          const dv = j + dj + cy[c] - v;
          best = Math.min(best, du * du + dv * dv);
        }
      }
      // Cupule : fond arrondi, crête vive entre deux voisines.
      relief[y * W + x] += 1.7 * g * Math.min(1, best);
      rough[y * W + x] += 0.1 * (Math.min(1, best) - 0.35);
    }
  }
  addNoise(relief, W, H, cellsFor(T, 85), cellsFor(T, 85), 2.2 * g, rng);
  addNoise(relief, W, H, cellsFor(T, 38), cellsFor(T, 38), 1.1 * g, rng);
  addNoise(rough, W, H, cellsFor(T, 160), cellsFor(T, 160), 0.14 * s.finish.rupture, rng);
  return { width: W, height: H, relief, roughness: rough };
}

export function textureMaps(kind: TextureKind, s: TextureSpec): TextureMaps {
  const m = kind === 'coupe' ? rakeMaps(s) : kind === 'libre' ? freeMaps(s) : fractureMaps(s);
  for (let k = 0; k < m.roughness.length; k++) m.roughness[k] = Math.min(1, Math.max(0.04, m.roughness[k]));
  return m;
}

/** Valeurs entières de 0 à 1024 : pas imperceptible, et images bien plus compressibles. */
const STEPS = 1024;

/** Carte de normales (tangente, convention OpenGL : vert vers +V), ligne du haut en premier. */
function normalMap(m: TextureMaps, sizeMM: number): [Uint16Array, Uint16Array, Uint16Array] {
  const { width: W, height: H, relief: h } = m;
  const R = new Uint16Array(W * H);
  const G = new Uint16Array(W * H);
  const B = new Uint16Array(W * H);
  // Pentes réelles (µm / µm) : l'effet est juste à l'échelle, sans intensité à régler.
  const ku = W / (2000 * sizeMM);
  const kv = H / (2000 * sizeMM);
  const code = (v: number) => Math.min(STEPS, Math.max(0, Math.round(v * STEPS)));
  for (let y = 0; y < H; y++) {
    const o = y * W;
    const up = ((y + 1) % H) * W;
    const dn = ((y + H - 1) % H) * W;
    const t = (H - 1 - y) * W;
    for (let x = 0; x < W; x++) {
      const nx = -(h[o + (x + 1 === W ? 0 : x + 1)] - h[o + (x === 0 ? W - 1 : x - 1)]) * ku;
      const ny = -(h[up + x] - h[dn + x]) * kv;
      const l = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      R[t + x] = code(0.5 + 0.5 * nx * l);
      G[t + x] = code(0.5 + 0.5 * ny * l);
      B[t + x] = code(0.5 + 0.5 * l);
    }
  }
  return [R, G, B];
}

/** Rugosité sur `steps` niveaux, ligne du haut en premier. */
function roughnessMap(m: TextureMaps, steps: number): Uint16Array {
  const { width: W, height: H, roughness } = m;
  const out = new Uint16Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out[(H - 1 - y) * W + x] = Math.round(roughness[y * W + x] * steps);
  return out;
}

export interface EncodedTexture {
  relief: Uint8Array;
  roughness: Uint8Array;
}

/** Images EXR (voir exr.ts), pour l'OBJ. */
export function encodeTexture(m: TextureMaps, sizeMM: number): EncodedTexture {
  const { width: W, height: H } = m;
  const half = Uint16Array.from({ length: STEPS + 1 }, (_, k) => toHalf(k / STEPS));
  const [R, G, B] = normalMap(m, sizeMM).map((c) => c.map((v) => half[v]));
  return {
    relief: writeEXR(W, H, [
      { name: 'R', data: R },
      { name: 'G', data: G },
      { name: 'B', data: B },
    ]),
    roughness: writeEXR(W, H, [{ name: 'Y', data: roughnessMap(m, 256).map((v) => half[v * 4]) }]),
  };
}

/** Images PNG pour le GLB : relief sur 16 bits, rugosité dans le vert et métal dans le bleu. */
export function encodeTexturePNG(m: TextureMaps, sizeMM: number): EncodedTexture {
  const { width: W, height: H } = m;
  const [R, G, B] = normalMap(m, sizeMM).map((c) => c.map((v) => Math.min(65535, v * 64)));
  const full = new Uint16Array(W * H).fill(255);
  return { relief: writePNG(W, H, 16, [R, G, B]), roughness: writePNG(W, H, 8, [full, roughnessMap(m, 255), full]) };
}

/** Fichiers d'image d'un export, dans l'ordre d'écriture. */
export function textureFile(kind: TextureKind, map: 'relief' | 'rugosite'): string {
  return `${kind}_${map}.exr`;
}
