import { describe, expect, it } from 'vitest';
import { unzlibSync } from 'fflate';
import { GlbWriter, type GlbInstance } from '../src/core/export/glb';
import { writePNG } from '../src/core/export/png';
import { encodeTexturePNG } from '../src/core/export/textures';
import { quatToMatrix } from '../src/core/export/transform';
import { composePreset, FORMS, MATERIALS } from '../src/core/presets/presets';
import { buildChipGrid, estimateDetail } from '../src/core/geometry/chip';
import { gridToMesh } from '../src/core/geometry/mesh';
import { PREVIEW_QUALITY, type ChipParams } from '../src/core/params';
import { binBoxes, binGeometry } from '../src/core/bin';
import { glbExportQuality, meshExportQuality } from '../src/app/quality';
import { meshVolume } from './helpers';

const finish = MATERIALS[0].finish;
const QUALITY = { ...PREVIEW_QUALITY, maxVertices: 4000 };
const chip = (over: Partial<ChipParams> = {}, seed = 3) => gridToMesh(buildChipGrid({ ...composePreset({ material: 'acier', process: 'tournage', form: '6.2' }), ...over }, seed, QUALITY));

interface Gltf {
  nodes: { name: string; mesh?: number; children?: number[]; rotation?: number[]; translation?: number[] }[];
  meshes: { name: string; primitives: { attributes: Record<string, number>; indices: number; material: number }[] }[];
  materials: { name: string; pbrMetallicRoughness: Record<string, unknown>; normalTexture?: { index: number } }[];
  accessors: { bufferView: number; componentType: number; count: number; type: string; min?: number[]; max?: number[] }[];
  bufferViews: { byteOffset: number; byteLength: number }[];
  buffers: { byteLength: number }[];
  scenes: { nodes: number[] }[];
  images?: { bufferView: number }[];
}

function read(parts: Uint8Array[]) {
  const file = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    file.set(p, o);
    o += p.length;
  }
  const d = new DataView(file.buffer);
  expect(new TextDecoder().decode(file.subarray(0, 4))).toBe('glTF');
  expect(d.getUint32(8, true)).toBe(file.length);
  const n = d.getUint32(12, true);
  expect(n % 4).toBe(0);
  const json = JSON.parse(new TextDecoder().decode(file.subarray(20, 20 + n))) as Gltf;
  const bin = 28 + n;
  expect(d.getUint32(20 + n, true)).toBe(file.length - bin);
  expect(json.buffers[0].byteLength).toBe(file.length - bin);
  const accessor = (i: number): number[] => {
    const a = json.accessors[i];
    const dim = { SCALAR: 1, VEC2: 2, VEC3: 3 }[a.type]!;
    const from = bin + json.bufferViews[a.bufferView].byteOffset;
    expect(from % 4).toBe(0);
    const size = a.componentType === 5123 ? 2 : 4;
    expect(a.count * dim * size).toBe(json.bufferViews[a.bufferView].byteLength);
    return Array.from({ length: a.count * dim }, (_, k) =>
      a.componentType === 5126 ? d.getFloat32(from + 4 * k, true) : a.componentType === 5125 ? d.getUint32(from + 4 * k, true) : d.getUint16(from + 2 * k, true),
    );
  };
  return { json, accessor, size: file.length };
}

const writer = (o: Partial<ConstructorParameters<typeof GlbWriter>[0]> = {}) => new GlbWriter({ unit: 'mm', uvMode: 'reel', uvScaleMM: 5, rootName: 'tas', finish, ...o });
const place = (i: number): GlbInstance => ({ name: `copeau_${i}`, transform: { q: [0, Math.sin(i), 0, Math.cos(i)], t: [10 * i, i, -i] } });

describe('export GLB', () => {
  it('écrit chaque modèle une seule fois : 500 copies ne pèsent presque rien', () => {
    const m = chip();
    const make = (n: number) => {
      const w = writer();
      w.addModel('modele_001', m, Array.from({ length: n }, (_, i) => place(i)));
      return read(w.finish());
    };
    const one = make(1);
    const many = make(500);
    expect(many.json.meshes.length).toBe(1);
    expect(many.json.nodes.filter((x) => x.mesh === 0).length).toBe(500);
    expect(many.size - one.size).toBeLessThan(500 * 250);
    // Tas regroupé sous un seul nœud.
    const root = many.json.nodes[many.json.scenes[0].nodes[0]];
    expect(root.name).toBe('tas');
    expect(root.children?.length).toBe(500);
    expect(one.json.scenes[0].nodes).toEqual([0]);
  });

  it('restitue la géométrie : même volume, normales unitaires sortantes, bornes exactes, UV retournées', () => {
    const m = chip();
    const w = writer();
    w.addModel('c', m, [place(1)]);
    const g = read(w.finish());
    expect(g.json.meshes[0].primitives.map((p) => g.json.materials[p.material].name)).toEqual(['face_coupe', 'face_libre', 'flancs', 'extremites']);
    let vol = 0;
    let agree = 0;
    let faces = 0;
    for (const p of g.json.meshes[0].primitives) {
      const P = g.accessor(p.attributes.POSITION);
      const N = g.accessor(p.attributes.NORMAL);
      const idx = g.accessor(p.indices);
      const a = g.json.accessors[p.attributes.POSITION];
      for (let c = 0; c < 3; c++) {
        const v = P.filter((_, k) => k % 3 === c);
        expect(a.min![c]).toBe(Math.min(...v));
        expect(a.max![c]).toBe(Math.max(...v));
      }
      for (let k = 0; k < N.length; k += 3) expect(Math.hypot(N[k], N[k + 1], N[k + 2])).toBeCloseTo(1, 4);
      expect(Math.max(...idx)).toBe(a.count - 1);
      for (let k = 0; k < idx.length; k += 3) {
        const [x, y, z] = [idx[k], idx[k + 1], idx[k + 2]].map((i) => P.slice(3 * i, 3 * i + 3));
        const cr = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
        vol += (cr[0] * z[0] + cr[1] * z[1] + cr[2] * z[2]) / 6;
        const e = [0, 1, 2].map((c) => y[c] - x[c]);
        const f = [0, 1, 2].map((c) => z[c] - x[c]);
        const n = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]];
        const i = idx[k] * 3;
        faces++;
        if (n[0] * N[i] + n[1] * N[i + 1] + n[2] * N[i + 2] > 0) agree++;
      }
    }
    const ref = meshVolume(m);
    expect(Math.abs(vol - ref) / ref).toBeLessThan(0.01);
    expect(agree / faces).toBeGreaterThan(0.97);
    const uv = g.accessor(g.json.meshes[0].primitives[0].attributes.TEXCOORD_0);
    const v0 = m.quads[m.groups[0] * 4];
    expect(uv[0]).toBeCloseTo(m.uvMM[v0 * 2] / 5, 5);
    expect(uv[1]).toBeCloseTo(1 - m.uvMM[v0 * 2 + 1] / 5, 5);
  });

  it('unités : en mètres, points et positions des copies sont divisés par mille', () => {
    const m = chip();
    const [mm, me] = (['mm', 'm'] as const).map((unit) => {
      const w = writer({ unit });
      w.addModel('c', m, [place(2)]);
      return read(w.finish());
    });
    expect(me.json.nodes[0].translation![0]).toBeCloseTo(mm.json.nodes[0].translation![0] / 1000, 9);
    expect(me.json.accessors[0].max![0]).toBeCloseTo(mm.json.accessors[0].max![0] / 1000, 6);
    expect(me.json.nodes[0].rotation).toEqual(mm.json.nodes[0].rotation);
  });

  it('couleurs de revenu : portées par les sommets, en linéaire', () => {
    const m = chip({ temperLevel: 0.6 });
    const w = writer();
    w.addModel('c', m, [place(0)]);
    const g = read(w.finish());
    const p = g.json.meshes[0].primitives[0];
    expect(g.json.materials[p.material].name).toBe('face_coupe_revenu');
    expect(g.json.materials[p.material].pbrMetallicRoughness.baseColorFactor).toEqual([1, 1, 1, 1]);
    const c = g.accessor(p.attributes.COLOR_0);
    const srgb = m.colors![m.vPos[m.quads[0]] * 3];
    expect(c[0]).toBeCloseTo(srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4, 5);
  });

  it('textures et bac', () => {
    const n = 8;
    const e = encodeTexturePNG({ width: n, height: n, relief: new Float32Array(n * n), roughness: new Float32Array(n * n).fill(0.4) }, 5);
    const w = writer();
    for (const k of ['coupe', 'libre', 'rupture'] as const) w.addTextures(k, e.relief, e.roughness);
    w.addModel('c', chip(), [place(0)]);
    w.addBoxes('bac', binBoxes(binGeometry({ length: 40, width: 20, height: 10 }, [3])));
    const g = read(w.finish());
    expect(g.json.images!.length).toBe(6);
    for (const m of g.json.materials.slice(0, 4)) {
      expect(m.normalTexture).toBeDefined();
      expect(m.pbrMetallicRoughness.metallicRoughnessTexture).toBeDefined();
      expect(m.pbrMetallicRoughness.roughnessFactor).toBe(1);
    }
    expect(g.json.nodes.map((x) => x.name)).toEqual(['copeau_0', 'bac', 'tas']);
    // Fond et 4 parois : 5 pavés de 6 faces.
    expect(g.json.accessors[g.json.meshes[1].primitives[0].indices].count).toBe(5 * 6 * 6);
  });
});

describe('écriture PNG', () => {
  /** Relecture d'un PNG RVB au filtre « Sub ». */
  const readPNG = (f: Uint8Array) => {
    const d = new DataView(f.buffer, f.byteOffset, f.byteLength);
    const w = d.getUint32(16);
    const h = d.getUint32(20);
    const bytes = f[24] / 8;
    const len = d.getUint32(33);
    expect(new TextDecoder().decode(f.subarray(37, 41))).toBe('IDAT');
    const raw = unzlibSync(f.subarray(41, 41 + len));
    const bpp = 3 * bytes;
    const px: number[] = [];
    for (let y = 0; y < h; y++) {
      const r = y * (w * bpp + 1);
      expect(raw[r]).toBe(1);
      for (let i = bpp; i < w * bpp; i++) raw[r + 1 + i] = raw[r + 1 + i] + raw[r + 1 + i - bpp];
      for (let k = 0; k < 3 * w; k++) px.push(bytes === 2 ? (raw[r + 1 + 2 * k] << 8) | raw[r + 2 + 2 * k] : raw[r + 1 + k]);
    }
    return px;
  };
  it('restitue les canaux en 8 et 16 bits', () => {
    for (const depth of [8, 16] as const) {
      let s = 7;
      const ch = () => Uint16Array.from({ length: 35 }, () => (s = (s * 48271) % 2147483647) & (depth === 8 ? 255 : 65535));
      const [r, g, b] = [ch(), ch(), ch()];
      const px = readPNG(writePNG(7, 5, depth, [r, g, b]));
      for (let k = 0; k < 35; k++) expect(px.slice(3 * k, 3 * k + 3)).toEqual([r[k], g[k], b[k]]);
    }
  });
  it('une surface plane donne une normale verticale et la rugosité dans le canal vert', () => {
    const e = encodeTexturePNG({ width: 4, height: 4, relief: new Float32Array(16), roughness: new Float32Array(16).fill(0.4) }, 5);
    expect(readPNG(e.relief).slice(0, 3)).toEqual([32768, 32768, 65535]);
    expect(readPNG(e.roughness).slice(0, 3)).toEqual([255, 102, 255]);
  });
});

describe('budget de détail à l’export', () => {
  const steel = (form: string) => composePreset({ material: 'acier', process: 'tournage', form });

  it('la prévision donne le nombre de sommets et la perte réels', () => {
    for (const form of ['5.2', '6.2', '1.2'])
      for (const maxVertices of [8000, 60_000]) {
        const q = { ...meshExportQuality('fin', 1), maxVertices };
        const g = buildChipGrid({ ...steel(form), avoidOverlap: false }, 9, q);
        const e = estimateDetail({ ...steel(form), avoidOverlap: false }, 9, q);
        expect(e.vertices).toBe(gridToMesh(g).positions.length / 3);
        expect(e.loss).toBeCloseTo(g.info.microAttenuation, 6);
      }
  });

  it('monter la résolution ne fait jamais perdre de détail, quelle que soit la taille du tas', () => {
    for (const f of FORMS)
      for (const n of [1, 3, 8, 30, 200, 1000])
        for (const quality of [meshExportQuality, glbExportQuality]) {
          const [std, fin, ultra] = (['standard', 'fin', 'ultra'] as const).map((d) => estimateDetail(steel(f.id), 4, quality(d, n)).loss);
          expect(fin, `ISO ${f.id}, ${n} copeaux`).toBeLessThanOrEqual(std + 0.02);
          expect(ultra, `ISO ${f.id}, ${n} copeaux`).toBeLessThanOrEqual(fin + 0.02);
        }
  });

  it('un tas de 1000 copeaux à 30 modèles garde ses micro-reliefs en GLB, pas en OBJ', () => {
    expect(estimateDetail(steel('5.2'), 4, meshExportQuality('fin', 1000)).loss).toBeGreaterThan(0.9);
    expect(estimateDetail(steel('5.2'), 4, glbExportQuality('fin', 30)).loss).toBeLessThan(0.1);
  });
});

describe('placement des copies', () => {
  it('la rotation d’un nœud suit la convention des autres exports (quaternion x, y, z, w)', () => {
    const { transform } = place(1);
    const R = quatToMatrix(transform.q);
    // Quart de tour autour de Y : X va vers −Z.
    const s = Math.SQRT1_2;
    expect(quatToMatrix([0, s, 0, s])[6]).toBeCloseTo(-1, 9);
    expect(R[4]).toBeCloseTo(1, 9);
  });
});
