import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, EXPORT_QUALITY, PREVIEW_QUALITY, type ChipParams } from '../src/core/params';
import { buildChipGrid, type ChipGrid } from '../src/core/geometry/chip';
import { gridToMesh } from '../src/core/geometry/mesh';
import { composePreset, FORMS, MATERIALS, varyParams } from '../src/core/presets/presets';
import { hashSeed } from '../src/core/rng';
import { allFinite, checkClosedManifold, countFolds, countSelfPenetrations, meshVolume } from './helpers';

const smooth: Partial<ChipParams> = {
  lamellaAmp: 0,
  striationAmp: 0,
  wavinessAmp: 0,
  segmentDepth: 0,
  microNoise: 0,
  thicknessNoise: 0,
  crackDensity: 0,
  burr: 0,
  macroNoise: 0,
  endBreak: 0,
  taper: 0,
  camber: 0,
  edgeThinning: 0,
  edgeRoundness: 0,
};

describe('géométrie du copeau', () => {
  it('produit un solide fermé, orienté et fini (preset par défaut)', () => {
    const m = gridToMesh(buildChipGrid(DEFAULT_PARAMS, 1234, PREVIEW_QUALITY));
    expect(allFinite(m.positions)).toBe(true);
    expect(allFinite(m.normals)).toBe(true);
    expect(allFinite(m.uvMM)).toBe(true);
    expect(allFinite(m.uv01)).toBe(true);
    const mf = checkClosedManifold(m);
    expect(mf).toEqual({ ok: true, boundary: 0, nonManifold: 0 });
    expect(meshVolume(m)).toBeGreaterThan(0);
  });

  it('respecte le volume nominal L × w × e pour un ruban lisse', () => {
    const p: ChipParams = { ...DEFAULT_PARAMS, ...smooth, length: 20, radius: 400, pitch: 0, width: 2, thickness: 0.2 };
    const m = gridToMesh(buildChipGrid(p, 7, EXPORT_QUALITY));
    const vol = meshVolume(m);
    expect(vol).toBeGreaterThan(20 * 2 * 0.2 * 0.95);
    expect(vol).toBeLessThan(20 * 2 * 0.2 * 1.03);
  });

  it('respecte le rayon et le pas demandés pour une hélice', () => {
    const p: ChipParams = { ...DEFAULT_PARAMS, ...smooth, length: 100, radius: 3, pitch: 4, width: 1, thickness: 0.1 };
    const g = buildChipGrid(p, 3, PREVIEW_QUALITY);
    expect(g.info.effectiveRadius).toBeCloseTo(3, 6);
    expect(g.info.effectivePitch).toBeCloseTo(4, 6);
    // Spires : L / (2π √(R² + c²))
    const c = 4 / (2 * Math.PI);
    expect(g.info.turns).toBeCloseTo(100 / (2 * Math.PI * Math.sqrt(9 + c * c)), 6);
    const m = gridToMesh(g);
    // Étendue : plus grande dimension ≈ pas × spires, plus petite ≈ diamètre
    const ext = [m.bounds[3] - m.bounds[0], m.bounds[4] - m.bounds[1], m.bounds[5] - m.bounds[2]];
    expect(ext[0]).toBeGreaterThan(4 * g.info.turns * 0.9);
    expect(ext[1]).toBeLessThan(2 * 3 + 1.2);
  });

  it('est déterministe pour une même seed et varie avec la seed', () => {
    const a = gridToMesh(buildChipGrid(DEFAULT_PARAMS, 42, PREVIEW_QUALITY));
    const b = gridToMesh(buildChipGrid(DEFAULT_PARAMS, 42, PREVIEW_QUALITY));
    const c = gridToMesh(buildChipGrid(DEFAULT_PARAMS, 43, PREVIEW_QUALITY));
    expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
    expect(Array.from(a.positions.slice(0, 300))).not.toEqual(Array.from(c.positions.slice(0, 300)));
  });

  it("évite l'interpénétration des spires quand l'option est active", () => {
    const p: ChipParams = { ...DEFAULT_PARAMS, ...smooth, pitch: 0.1, radiusGrowth: 0, width: 1.5, radius: 2, length: 60 };
    const g = buildChipGrid(p, 1, PREVIEW_QUALITY);
    expect(g.info.effectivePitch).toBeGreaterThanOrEqual(1.5);
  });

  it('reste valide avec tous les micro-reliefs au maximum', () => {
    const p: ChipParams = {
      ...DEFAULT_PARAMS,
      lamellaAmp: 50,
      lamellaFreq: 40,
      striationAmp: 20,
      striationFreq: 40,
      segmentDepth: 0.8,
      segmentFreq: 30,
      crackDensity: 20,
      crackDepth: 1,
      burr: 100,
      burrSide: 'deux',
      microNoise: 30,
      thicknessNoise: 0.5,
      endBreak: 1,
      macroNoise: 1,
      tangle: 1,
      twist: 60,
      linkedSegments: 4,
      neck: 0.9,
    };
    const m = gridToMesh(buildChipGrid(p, 99, PREVIEW_QUALITY));
    expect(allFinite(m.positions)).toBe(true);
    expect(checkClosedManifold(m).ok).toBe(true);
    expect(m.positions.length / 3).toBeLessThanOrEqual(PREVIEW_QUALITY.maxVertices + 2 * 200 * 30);
  });
});

describe('réalisme des bords, des faces et des ruptures', () => {
  const steel = composePreset({ material: 'acier', process: 'tournage', form: '5.2' });
  const at = (g: ChipGrid, i: number, j: number) => [0, 1, 2].map((c) => g.pos[(i * g.M + j) * 3 + c]);
  const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const spread = (v: number[]) => {
    const m = v.reduce((a, b) => a + b, 0) / v.length;
    return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) / m;
  };

  it('une entaille reste au bord : elle ne déforme pas le milieu du copeau', () => {
    const p: ChipParams = { ...DEFAULT_PARAMS, ...smooth, length: 20, radius: 400, pitch: 0, width: 2, thickness: 0.1, crackSide: 'B', crackDensity: 2, crackDepth: 0.3, crackIrregularity: 0.8 };
    const g = buildChipGrid(p, 7, EXPORT_QUALITY);
    const half: number[] = [];
    const full: number[] = [];
    for (let i = Math.floor(0.2 * g.rings); i < 0.8 * g.rings; i++) {
      half.push(dist(at(g, i, 0), at(g, i, g.nW / 2)));
      full.push(dist(at(g, i, 0), at(g, i, g.nW)));
    }
    expect(spread(half)).toBeLessThan(0.02);
    expect(spread(full)).toBeGreaterThan(0.02);
  });

  it('la face de coupe est lisse le long du copeau, la face libre est lamellaire', () => {
    const g = buildChipGrid({ ...steel, crackDensity: 0, macroNoise: 0, thicknessNoise: 0, wavinessAmp: 0 }, 3, EXPORT_QUALITY);
    // Relief le long de la fibre : écart d'un point à la corde de ses voisins, au milieu de la face.
    const relief = (j: number) => {
      let sum = 0;
      let n = 0;
      for (let i = Math.floor(0.3 * g.rings); i < 0.7 * g.rings; i++, n++) {
        const [a, b, c] = [at(g, i - 1, j), at(g, i, j), at(g, i + 1, j)];
        sum += Math.hypot(...([0, 1, 2].map((k) => b[k] - 0.5 * (a[k] + c[k])) as [number, number, number]));
      }
      return sum / n;
    };
    const coupe = relief(g.nW / 2);
    const libre = relief(g.nW + g.nE + g.nW / 2);
    expect(libre).toBeGreaterThan(5 * coupe);
  });

  it('les ruptures sont grenues, et planes sans « cassure des extrémités »', () => {
    // Grain : écart moyen de la face de rupture à la surface lisse tendue entre ses deux grands bords.
    const grain = (endBreak: number) => {
      const p: ChipParams = { ...DEFAULT_PARAMS, ...smooth, length: 20, radius: 400, pitch: 0, width: 1.2, thickness: 0.12, endBreak };
      const g = buildChipGrid(p, 5, EXPORT_QUALITY);
      const mid = Math.floor(g.rings / 2);
      const t = [0, 1, 2].map((c) => at(g, mid + 1, 0)[c] - at(g, mid, 0)[c]);
      const tl = Math.hypot(t[0], t[1], t[2]);
      const h = (a: number, b: number) => {
        const o = (a * (g.nE + 1) + b) * 3;
        return (g.cap0[o] * t[0] + g.cap0[o + 1] * t[1] + g.cap0[o + 2] * t[2]) / tl;
      };
      let sum = 0;
      for (let a = 1; a < g.nW; a++)
        for (let b = 1; b < g.nE; b++) sum += Math.abs(h(a, b) - ((1 - b / g.nE) * h(a, 0) + (b / g.nE) * h(a, g.nE)));
      return sum / ((g.nW - 1) * (g.nE - 1));
    };
    expect(grain(0)).toBeLessThan(0.0005);
    expect(grain(0.5)).toBeGreaterThan(0.002);
  });

  it('reste un solide fermé et de volume positif pour chaque matière et chaque forme', { timeout: 60000 }, () => {
    for (const m of MATERIALS)
      for (const f of FORMS) {
        const p = composePreset({ material: m.id, process: 'tournage', form: f.id });
        const g = buildChipGrid({ ...p, length: Math.min(p.length, 12), avoidOverlap: false }, 11, { ...PREVIEW_QUALITY, maxVertices: 6000 });
        const mesh = gridToMesh(g);
        const label = `${m.id} ISO ${f.id}`;
        expect(allFinite(mesh.positions), label).toBe(true);
        expect(checkClosedManifold(mesh).ok, label).toBe(true);
        expect(meshVolume(mesh), label).toBeGreaterThan(0);
      }
  });
});

describe('éviter les auto-intersections', () => {
  const exclusion = (p: ChipParams) => 2.5 * p.width + 1;
  // Cas du signalement : aluminium, tubulaire enchevêtré (L 350, R 2.08, pas 1.49, enchevêtrement 0.6)
  const reported = composePreset({ material: 'aluminium', process: 'tournage', form: '2.3' });

  it('le contrôle indépendant détecte bien les traversées quand l’option est désactivée', () => {
    const g = buildChipGrid({ ...reported, avoidOverlap: false }, 1, PREVIEW_QUALITY);
    expect(g.info.selfContacts).toBeNull();
    expect(countSelfPenetrations(g, exclusion(reported))).toBeGreaterThan(0);
    // … et une pliure franche (anneau qui recule le long de la fibre).
    const ring = (z: number) => [0, 0, z, 1, 0, z, 1, 1, z, 0, 1, z];
    const folded = { rings: 4, M: 4, nW: 1, nE: 1, pos: Float64Array.from([...ring(0), ...ring(1), ...ring(0.4), ...ring(2)]) };
    expect(countFolds(folded as unknown as ChipGrid)).toBeGreaterThan(0);
  });

  it('supprime toutes les traversées du cas signalé', () => {
    expect(reported.length).toBe(350);
    expect(reported.tangle).toBeCloseTo(0.6, 6);
    const g = buildChipGrid(reported, 1, PREVIEW_QUALITY);
    expect(g.info.selfContacts!.initial).toBeGreaterThan(0);
    expect(g.info.selfContacts!.residual).toBe(0);
    expect(countSelfPenetrations(g, exclusion(reported))).toBe(0);
    expect(countFolds(g)).toBe(0);
    expect(checkClosedManifold(gridToMesh(g)).ok).toBe(true);
  });

  it('supprime les traversées des formes à risque, quels que soient la seed et le procédé', { timeout: 300000 }, () => {
    const cases = [
      ['tournage', 'inox', '1.3'],
      ['tournage', 'acier', '2.1'],
      ['tournage', 'acier', '2.3'],
      ['tournage', 'titane', '4.3'],
      ['tournage', 'cuivre', '5.3'],
      ['tournage', 'laiton', '6.1'],
      ['tournage', 'superalliage', '2.3'],
      ['gorge', 'superalliage', '2.3'],
      ['percage', 'aluminium', '2.3'],
    ] as const;
    for (const [process, material, form] of cases) {
      const base = composePreset({ material, process, form });
      for (const seed of [1, 3, 7, 42]) {
        const p = varyParams(base, seed, 0, 0.5);
        const g = buildChipGrid(p, hashSeed(seed, 0), PREVIEW_QUALITY);
        const label = `${process} ${material} ISO ${form} seed ${seed}`;
        expect(g.info.selfContacts!.residual, label).toBe(0);
        expect(countSelfPenetrations(g, exclusion(p)), label).toBe(0);
        // Aucune pliure ajoutée : la fibre s'écarte sans se replier (les liaisons ISO 6.1 sont
        // des pliures voulues, présentes aussi sans l'option).
        const off = buildChipGrid({ ...p, avoidOverlap: false }, hashSeed(seed, 0), PREVIEW_QUALITY);
        const folds0 = countFolds(off);
        expect(countFolds(g), label).toBeLessThanOrEqual(folds0 + Math.max(2, 0.05 * folds0));
      }
    }
  });

  it('ne modifie pas un copeau qui ne se traverse pas', () => {
    const p = composePreset({ material: 'acier', process: 'tournage', form: '5.2' });
    const g = buildChipGrid(p, 1, PREVIEW_QUALITY);
    expect(g.info.selfContacts).toEqual({ initial: 0, residual: 0 });
  });
});

describe('cohérence aperçu / export', () => {
  it("place le copeau exactement au même endroit quelle que soit la résolution", () => {
    const a = buildChipGrid(DEFAULT_PARAMS, 9, PREVIEW_QUALITY);
    const b = buildChipGrid(DEFAULT_PARAMS, 9, EXPORT_QUALITY);
    expect(Array.from(a.colliders)).toEqual(Array.from(b.colliders));
    const ma = gridToMesh(a);
    const mb = gridToMesh(b);
    for (let k = 0; k < 6; k++) expect(Math.abs(ma.bounds[k] - mb.bounds[k])).toBeLessThan(0.05);
  });
});
