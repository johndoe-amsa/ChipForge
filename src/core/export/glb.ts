import { GROUP_NAMES, type ChipMesh } from '../geometry/mesh';
import { BOX_FACES, boxCorners, type Box } from '../bin';
import type { LengthUnit, UvMode } from './obj';
import { GROUP_TEXTURE, type SurfaceFinish, type TextureKind } from './textures';
import type { RigidTransform } from './transform';

/**
 * Exporteur GLB (glTF 2.0 binaire), écrit sans dépendance ni extension.
 *
 * Chaque modèle de copeau n'est écrit qu'une fois ; les copeaux d'un tas sont des nœuds placés qui
 * s'y réfèrent. Un tas de 1000 copeaux pèse donc le poids de ses modèles, et ceux-ci gardent tous
 * leurs micro-reliefs. Blender et KeyShot retrouvent les copies comme des copies.
 */

export interface GlbOptions {
  /** mm : 1 unité = 1 mm (comme l'OBJ) ; m : taille réelle (le glTF est en mètres). */
  unit: LengthUnit;
  uvMode: UvMode;
  uvScaleMM: number;
  /** Nom du nœud qui regroupe un tas. */
  rootName: string;
  finish: SurfaceFinish;
}

export interface GlbInstance {
  name: string;
  transform: RigidTransform;
}

const FLOAT = 5126;
const U16 = 5123;
const U32 = 5125;
const ARRAY = 34962;
const ELEMENT = 34963;

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

type Json = Record<string, unknown>;

/** Un groupe de faces d'un modèle, prêt à écrire. */
export interface GlbPrimitive {
  group: string;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  /** Couleurs de revenu (linéaires), ou null. */
  colors: Float32Array | null;
  indices: Uint16Array | Uint32Array;
  min: number[];
  max: number[];
}

function boundsOf(p: Float32Array): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    const c = i % 3;
    if (p[i] < min[c]) min[c] = p[i];
    if (p[i] > max[c]) max[c] = p[i];
  }
  return { min, max };
}

/**
 * Tableaux glTF d'un modèle de copeau. `shift` (rang du modèle) décale ses UV à l'échelle réelle : la
 * répétition des textures ne se voit pas d'un modèle à l'autre.
 */
export function encodeGlbModel(m: ChipMesh, opt: Pick<GlbOptions, 'unit' | 'uvMode' | 'uvScaleMM'>, shift: number): GlbPrimitive[] {
  const scale = opt.unit === 'm' ? 0.001 : 1;
  const real = opt.uvMode === 'reel';
  const uv = real ? m.uvMM : m.uv01;
  const us = real ? 1 / Math.max(1e-6, opt.uvScaleMM) : 1;
  const du = real ? (shift * 0.7548776662) % 1 : 0;
  const dv = real ? (shift * 0.5698402909) % 1 : 0;
  const out: GlbPrimitive[] = [];
  for (let g = 0; g < GROUP_NAMES.length; g++) {
    const start = m.groups[g * 2] * 4;
    const end = start + m.groups[g * 2 + 1] * 4;
    if (end === start) continue;
    // Les sommets de rendu d'un groupe se suivent : une plage par groupe.
    let lo = Infinity;
    let hi = -1;
    for (let i = start; i < end; i++) {
      if (m.quads[i] < lo) lo = m.quads[i];
      if (m.quads[i] > hi) hi = m.quads[i];
    }
    const n = hi - lo + 1;
    const positions = new Float32Array(n * 3);
    const normals = new Float32Array(n * 3);
    const uvs = new Float32Array(n * 2);
    const colors = m.colors ? new Float32Array(n * 3) : null;
    for (let v = 0; v < n; v++) {
      const p = m.vPos[lo + v] * 3;
      const q = m.vNrm[lo + v] * 3;
      const l = Math.hypot(m.normals[q], m.normals[q + 1], m.normals[q + 2]);
      for (let c = 0; c < 3; c++) {
        positions[v * 3 + c] = m.positions[p + c] * scale;
        normals[v * 3 + c] = l > 1e-9 ? m.normals[q + c] / l : c === 1 ? 1 : 0;
        if (colors) colors[v * 3 + c] = linear(m.colors![p + c]);
      }
      uvs[v * 2] = uv[(lo + v) * 2] * us + du;
      // glTF : origine des UV en haut à gauche.
      uvs[v * 2 + 1] = 1 - (uv[(lo + v) * 2 + 1] * us + dv);
    }
    const count = ((end - start) / 4) * 6;
    const indices = n <= 65535 ? new Uint16Array(count) : new Uint32Array(count);
    const d2 = (a: number, b: number) =>
      (positions[a * 3] - positions[b * 3]) ** 2 + (positions[a * 3 + 1] - positions[b * 3 + 1]) ** 2 + (positions[a * 3 + 2] - positions[b * 3 + 2]) ** 2;
    let o = 0;
    for (let i = start; i < end; i += 4) {
      const a = m.quads[i] - lo;
      const b = m.quads[i + 1] - lo;
      const c = m.quads[i + 2] - lo;
      const d = m.quads[i + 3] - lo;
      // Coupe selon la diagonale la plus courte : les reliefs restent nets.
      const ac = d2(a, c) <= d2(b, d);
      indices[o++] = a;
      indices[o++] = b;
      indices[o++] = ac ? c : d;
      indices[o++] = ac ? a : b;
      indices[o++] = c;
      indices[o++] = d;
    }
    out.push({ group: GROUP_NAMES[g], positions, normals, uvs, colors, indices, ...boundsOf(positions) });
  }
  return out;
}

export class GlbWriter {
  private readonly parts: Uint8Array[] = [];
  private size = 0;
  private readonly views: Json[] = [];
  private readonly accessors: Json[] = [];
  private readonly meshes: Json[] = [];
  private readonly nodes: Json[] = [];
  private readonly materials: Json[] = [];
  private readonly materialIds = new Map<string, number>();
  private readonly images: Json[] = [];
  private readonly textures: Json[] = [];
  private readonly maps = new Map<TextureKind, { relief: number; roughness: number }>();
  private readonly scale: number;

  constructor(private readonly opt: GlbOptions) {
    this.scale = opt.unit === 'm' ? 0.001 : 1;
  }

  private view(data: Uint8Array | Float32Array | Uint16Array | Uint32Array, target?: number): number {
    const bytes = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
    this.views.push({ buffer: 0, byteOffset: this.size, byteLength: bytes.length, ...(target ? { target } : {}) });
    this.parts.push(bytes);
    this.size += bytes.length;
    const pad = (4 - (this.size % 4)) % 4;
    if (pad) this.parts.push(new Uint8Array(pad));
    this.size += pad;
    return this.views.length - 1;
  }

  private vec(data: Float32Array, dim: 2 | 3, box?: { min: number[]; max: number[] }): number {
    this.accessors.push({ bufferView: this.view(data, ARRAY), componentType: FLOAT, count: data.length / dim, type: `VEC${dim}`, ...(box ? { min: box.min, max: box.max } : {}) });
    return this.accessors.length - 1;
  }

  private indices(data: Uint16Array | Uint32Array): number {
    this.accessors.push({ bufferView: this.view(data, ELEMENT), componentType: data instanceof Uint16Array ? U16 : U32, count: data.length, type: 'SCALAR' });
    return this.accessors.length - 1;
  }

  /** Images de relief et de rugosité (PNG) ; à fournir avant le premier modèle. */
  addTextures(kind: TextureKind, relief: Uint8Array, roughness: Uint8Array): void {
    const add = (name: string, png: Uint8Array) => {
      this.images.push({ name, mimeType: 'image/png', bufferView: this.view(png) });
      this.textures.push({ sampler: 0, source: this.images.length - 1 });
      return this.textures.length - 1;
    };
    this.maps.set(kind, { relief: add(`${kind}_relief`, relief), roughness: add(`${kind}_rugosite`, roughness) });
  }

  private material(group: string, tinted: boolean): number {
    const name = tinted ? `${group}_revenu` : group;
    let id = this.materialIds.get(name);
    if (id !== undefined) return id;
    const { finish } = this.opt;
    const kind = GROUP_TEXTURE[group];
    const maps = this.maps.get(kind);
    id = this.materials.length;
    this.materials.push({
      name,
      pbrMetallicRoughness: {
        // Couleurs de revenu : portées par les sommets, multipliées par ce facteur.
        baseColorFactor: tinted ? [1, 1, 1, 1] : [...finish.color, 1],
        metallicFactor: finish.metallic,
        roughnessFactor: maps ? 1 : finish[kind],
        ...(maps ? { metallicRoughnessTexture: { index: maps.roughness } } : {}),
      },
      ...(maps ? { normalTexture: { index: maps.relief } } : {}),
    });
    this.materialIds.set(name, id);
    return id;
  }

  /** Écrit un modèle de copeau et place ses copies. */
  addModel(name: string, m: ChipMesh, instances: GlbInstance[]): void {
    this.addEncoded(name, encodeGlbModel(m, this.opt, this.maps.size ? this.meshes.length : 0), instances);
  }

  /** Ajoute un modèle déjà encodé (par un autre worker) et place ses copies. */
  addEncoded(name: string, model: GlbPrimitive[], instances: GlbInstance[]): void {
    const primitives = model.map((p) => {
      const attributes: Json = { POSITION: this.vec(p.positions, 3, p), NORMAL: this.vec(p.normals, 3), TEXCOORD_0: this.vec(p.uvs, 2) };
      if (p.colors) attributes.COLOR_0 = this.vec(p.colors, 3);
      return { attributes, indices: this.indices(p.indices), material: this.material(p.group, !!p.colors) };
    });
    this.meshes.push({ name, primitives });
    for (const inst of instances) this.place(inst, this.meshes.length - 1);
  }

  private place({ name, transform: { q, t } }: GlbInstance, mesh: number): void {
    const l = Math.hypot(...q) || 1;
    this.nodes.push({ name, mesh, rotation: q.map((c) => c / l), translation: t.map((c) => c * this.scale) });
  }

  /** Objet fait de pavés (bac à copeaux), déjà placé dans le repère de la scène. */
  addBoxes(name: string, boxes: Box[]): void {
    const pos: number[] = [];
    const nrm: number[] = [];
    const idx: number[] = [];
    for (const box of boxes) {
      const P = boxCorners(box);
      for (const { v, n } of BOX_FACES) {
        const o = pos.length / 3;
        for (const c of v) {
          pos.push(...P[c].map((x) => x * this.scale));
          nrm.push(...n);
        }
        idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
      }
    }
    this.materials.push({ name, pbrMetallicRoughness: { baseColorFactor: [0.45, 0.47, 0.5, 1], metallicFactor: 1, roughnessFactor: 0.45 } });
    const positions = Float32Array.from(pos);
    const attributes = { POSITION: this.vec(positions, 3, boundsOf(positions)), NORMAL: this.vec(Float32Array.from(nrm), 3) };
    this.meshes.push({ name, primitives: [{ attributes, indices: this.indices(Uint16Array.from(idx)), material: this.materials.length - 1 }] });
    this.nodes.push({ name, mesh: this.meshes.length - 1 });
  }

  /** Assemble le fichier : en-tête, JSON, puis données binaires (blocs non recopiés). */
  finish(): Uint8Array[] {
    let roots = this.nodes.map((_, i) => i);
    const nodes = [...this.nodes];
    if (roots.length > 1) {
      nodes.push({ name: this.opt.rootName, children: roots });
      roots = [nodes.length - 1];
    }
    const json = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: '2.0', generator: 'ChipForge' },
        scene: 0,
        scenes: [{ nodes: roots }],
        nodes,
        meshes: this.meshes,
        materials: this.materials,
        ...(this.images.length
          ? { textures: this.textures, images: this.images, samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] }
          : {}),
        accessors: this.accessors,
        bufferViews: this.views,
        buffers: [{ byteLength: this.size }],
      }),
    );
    const pad = (4 - (json.length % 4)) % 4;
    const total = 12 + 8 + json.length + pad + 8 + this.size;
    if (total > 0xffffffff) throw new Error('Fichier GLB trop volumineux (4 Go au maximum) : réduisez la résolution ou le nombre de modèles.');
    const head = new Uint8Array(20 + json.length + pad + 8).fill(0x20);
    const view = new DataView(head.buffer);
    view.setUint32(0, 0x46546c67, true); // « glTF »
    view.setUint32(4, 2, true);
    view.setUint32(8, total, true);
    view.setUint32(12, json.length + pad, true);
    view.setUint32(16, 0x4e4f534a, true); // « JSON »
    head.set(json, 20);
    view.setUint32(20 + json.length + pad, this.size, true);
    view.setUint32(24 + json.length + pad, 0x004e4942, true); // « BIN »
    return [head, ...this.parts];
  }
}
