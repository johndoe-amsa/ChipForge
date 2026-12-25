import type { ChipParams, QualitySettings } from '../params';
import { Noise } from '../noise';
import { Rng } from '../rng';
import { buildSpine, deriveShape, len3, newFrame, sampleSpine, smoothstep, type FrameSample, type ShapeDerived, type Spine } from './spine';
import { relaxSpine } from './relax';
import { TemperField, temperActive, type TemperChart } from '../temper';

/**
 * Construction d'un copeau sous forme de grille structurée :
 *  - les anneaux suivent la fibre (abscisse s),
 *  - le périmètre de chaque section est découpé en 4 zones nommées :
 *    face de coupe (frottée sur l'outil, convexe), flanc B, face libre (lamellaire, concave), flanc A,
 *  - les deux extrémités sont fermées par des carreaux de Coons.
 *
 * Cette topologie « boîte » (6 carreaux) sert à la fois au maillage quad (OBJ) et aux
 * surfaces B-spline du STEP, ce qui garantit des arêtes partagées exactes.
 */

export const GROUP_NAMES = ['face_coupe', 'face_libre', 'flancs', 'extremites'] as const;
export type GroupName = (typeof GROUP_NAMES)[number];

export interface ChipInfo {
  rings: number;
  widthSegments: number;
  thicknessSegments: number;
  turns: number;
  effectivePitch: number;
  effectiveGrowth: number;
  effectiveRadius: number;
  /** Atténuation appliquée aux micro-reliefs faute de résolution (0 = aucune, 1 = totalement lissés). */
  microAttenuation: number;
  /** Zones d'auto-intersection : détectées puis restantes après résolution (null si l'option est désactivée). */
  selfContacts: { initial: number; residual: number } | null;
}

export interface ChipGrid {
  rings: number;
  nW: number;
  nE: number;
  M: number;
  /** Positions finales (repère local, mm) : rings × M × 3. */
  pos: Float64Array;
  /** Surface de dépliage UV : bords réels (entailles comprises), sans micro-reliefs. */
  base: Float64Array;
  /** Carreaux d'extrémité (grille de Coons) : (nW + 1) × (nE + 1) × 3. */
  cap0: Float64Array;
  cap1: Float64Array;
  /** Coordonnées de section (x, y en mm) des carreaux d'extrémité, pour les UVs. */
  capSec0: Float64Array;
  capSec1: Float64Array;
  /** Vrai si l'ordre naturel des quads est orienté vers l'intérieur. */
  flip: boolean;
  /** Boîtes de collision le long de la fibre : centre(3) quaternion(4) demi-tailles(3). */
  colliders: Float32Array;
  /** Couleurs de revenu : niveau de teinte (0–1) par sommet de la grille (rings × M), ou null. */
  temper: { chart: TemperChart; level: Float32Array } | null;
  info: ChipInfo;
}

const TAU = Math.PI * 2;
/** Itérations de relaxation par essai, et nombre de réglages d'évitement alternatifs. */
const RELAX_BUDGET = 240;
const RELAX_VARIANTS = 2;

interface Longi {
  s: number;
  halfW: number;
  crackA: number;
  crackB: number;
  tBase: number;
  wav: number;
  burrA: number;
  burrB: number;
  segPhase: number;
  /** Abscisses latérales (mm) des bords réels, entailles et dents comprises. */
  xA: number;
  xB: number;
  /** Force du déchirement des lèvres (0 = bords lisses). */
  torn: number;
  /** Déchirure locale de chaque bord (0 = bord sain, 1 = fond d'une entaille). */
  tearA: number;
  tearB: number;
  /** Soulèvement local de la lèvre de chaque bord (mm). */
  liftA: number;
  liftB: number;
  /** Étirement local de la lèvre (0–1), variable le long du bord. */
  thinA: number;
  thinB: number;
  /** Amincissement par striction au voisinage d'une rupture (0–1). */
  neck: number;
}

interface Edges {
  xAin: number;
  xBin: number;
  dA: number;
  dB: number;
  ycA: number;
  ylA: number;
  ycB: number;
  ylB: number;
  /** Retraits des bords de la face (mm) et exposants de leur répartition sur la largeur. */
  DA: number;
  DB: number;
  eA: number;
  eB: number;
}

function newLongi(): Longi {
  return { s: 0, halfW: 0, crackA: 0, crackB: 0, tBase: 0, wav: 0, burrA: 0, burrB: 0, segPhase: 0, xA: 0, xB: 0, torn: 0, tearA: 0, tearB: 0, liftA: 0, liftB: 0, thinA: 0, thinB: 0, neck: 0 };
}

function newEdges(): Edges {
  return { xAin: 0, xBin: 0, dA: 0, dB: 0, ycA: 0, ylA: 0, ycB: 0, ylB: 0, DA: 0, DB: 0, eA: 1, eB: 1 };
}

/**
 * Déchirures le long d'un bord, triées par abscisse. Comme sur un vrai copeau, elles ne se
 * ressemblent pas : beaucoup de petites amorces et quelques déchirures franches, un flanc raide
 * et un flanc couché, un fond plus ou moins aigu.
 */
class CrackLine {
  readonly pos: Float64Array;
  readonly depth: Float64Array;
  /** Demi-largeurs de part et d'autre du fond. */
  readonly hwL: Float64Array;
  readonly hwR: Float64Array;
  /** Exposant du profil : > 1 fond aigu, < 1 fond arrondi. */
  readonly pw: Float64Array;

  constructor(rng: Rng, L: number, density: number, depth: number, irr: number) {
    const v: [number, number, number, number, number][] = [];
    if (density > 0 && depth > 0) {
      const spacing = 1 / density;
      let s = rng.next() * spacing;
      while (s < L && v.length < 20000) {
        const heavy = 0.12 + 1.25 * Math.pow(rng.next(), 2.4);
        const d = depth * (1 + (heavy - 1) * irr);
        const hw = Math.max(d * (0.35 + 0.75 * rng.next()), 0.008);
        const skew = irr * 0.75 * (2 * rng.next() - 1);
        v.push([s, d, hw * (1 + skew), hw * (1 - skew), 1.25 + irr * (1.5 * rng.next() - 0.55)]);
        // Espacement très dispersé : déchirures groupées, puis portions presque intactes.
        const gap = 1 - irr + irr * Math.min(3.5, -Math.log(1 - 0.98 * rng.next()));
        s += spacing * Math.max(0.12, gap);
      }
    }
    const col = (k: number) => Float64Array.from(v, (c) => c[k]);
    this.pos = col(0);
    this.depth = col(1);
    this.hwL = col(2);
    this.hwR = col(3);
    this.pw = col(4);
  }

  get meanHalfWidth(): number {
    const n = this.pos.length;
    if (n === 0) return 0;
    let t = 0;
    let w = 0;
    // Pondérée par la profondeur : ce sont les déchirures visibles qui imposent la résolution.
    for (let k = 0; k < n; k++) {
      t += this.depth[k] * 0.5 * (this.hwL[k] + this.hwR[k]);
      w += this.depth[k];
    }
    return t / w;
  }

  at(s: number): number {
    const n = this.pos.length;
    if (n === 0) return 0;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pos[mid] <= s) lo = mid;
      else hi = mid - 1;
    }
    let c = 0;
    for (let k = Math.max(0, lo - 3); k <= Math.min(n - 1, lo + 3); k++) {
      const u = s - this.pos[k];
      const t = 1 - (u < 0 ? -u / this.hwL[k] : u / this.hwR[k]);
      if (t > 0) c = Math.max(c, this.depth[k] * Math.pow(t, this.pw[k]));
    }
    return c;
  }
}

/** Part d'épaisseur perdue au bord d'une lèvre étirée : plus fine là où elle est déchirée. */
const lip = (thin: number, tear: number) => Math.min(0.78, 0.36 + 0.36 * thin + 0.2 * tear);

/** Évaluation de la section transversale (coordonnées x largeur / y épaisseur). */
class SectionEval {
  readonly cracksA: CrackLine;
  readonly cracksB: CrackLine;
  private readonly noise: Noise;
  private readonly links: number[];
  private readonly linkSigma: number;
  private readonly wavPhase: number;
  // Atténuations anti-repliement (résolution insuffisante)
  attLam = 1;
  attSeg = 1;
  attStr = 1;
  attWav = 1;
  attNoise = 1;
  attCrack = 1;
  /** Bruit de la face de coupe, étiré le long de la fibre : seule la résolution en largeur compte. */
  attRake = 1;
  /** Amplitude (mm) et échelle (mm) du déchiquetage des bords. */
  ragged = 0;
  raggedScale = 0.1;
  /** Dents de bord formées par les lamelles (mm). */
  tooth = 0;
  /** Déchirement des bords (0–1) : lèvres amincies et soulevées ; longueur caractéristique (mm). */
  feather = 0;
  featherLen = 0.05;
  /** Granulation des flancs déchirés. */
  flankRough = 0;
  sppLam = 99;
  sppSeg = 99;
  private hw = 0.05;

  constructor(
    private readonly p: ChipParams,
    seed: number,
    links: number[],
    private readonly nW: number,
    private readonly nE: number,
  ) {
    const rng = new Rng(seed ^ 0x6c8e9cf5);
    this.noise = new Noise(seed ^ 0x1b56c4e9);
    const sides = p.crackSide;
    this.cracksA = new CrackLine(rng, p.length, sides === 'B' ? 0 : p.crackDensity, p.crackDepth, p.crackIrregularity);
    this.cracksB = new CrackLine(rng, p.length, sides === 'A' ? 0 : p.crackDensity, p.crackDepth, p.crackIrregularity);
    this.links = links;
    this.linkSigma = 0.35 * p.width + (0.06 * p.length) / Math.max(1, p.linkedSegments);
    this.wavPhase = rng.next() * TAU;
  }

  setResolution(hs: number, hw: number): void {
    const p = this.p;
    const spp = (f: number, h: number) => (f > 0 ? 1 / (f * h) : 99);
    this.hw = hw;
    this.sppLam = spp(p.lamellaFreq, hs);
    this.sppSeg = spp(p.segmentFreq, hs);
    this.attLam = smoothstep(2, 4, this.sppLam);
    this.attSeg = smoothstep(2, 4, this.sppSeg);
    this.attWav = smoothstep(2, 4, spp(p.wavinessFreq, hs));
    this.attStr = smoothstep(2, 4, spp(p.striationFreq, hw));
    const ns = Math.max(1e-4, p.microNoiseScale);
    this.attNoise = smoothstep(1.2, 2.5, ns / Math.max(hs, hw));
    this.attRake = smoothstep(1.2, 2.5, ns / hw);
    // Entailles plus étroites que le pas d'anneau : estompées plutôt qu'échantillonnées au hasard.
    const hwCrack = Math.min(this.cracksA.meanHalfWidth || Infinity, this.cracksB.meanHalfWidth || Infinity);
    this.attCrack = Number.isFinite(hwCrack) ? smoothstep(0.6, 1.6, hwCrack / hs) : 1;
    this.raggedScale = Math.max(0.03, 0.6 * p.crackDepth + 0.02);
    const torn = p.crackDensity > 0 && p.crackDepth > 0;
    const rag = torn ? p.crackDepth * (0.4 + 0.6 * p.crackIrregularity) : 0;
    this.ragged = 0.3 * rag * smoothstep(1, 2.5, this.raggedScale / hs);
    this.tooth = p.lamellaAmp > 0 ? 0.35 * rag * this.attLam : 0;
    this.featherLen = 0.45 * p.thickness;
    this.feather = torn ? Math.min(1, p.crackDepth / (0.5 * p.thickness)) * smoothstep(0.7, 1.6, this.featherLen / hw) : 0;
    this.flankRough = torn ? (0.3 + 0.7 * p.crackIrregularity) * smoothstep(1.2, 2.5, (0.4 * p.thickness) / hs) : 0;
  }

  /** Atténuation moyenne pondérée des micro-reliefs, pour information. */
  microAttenuation(): number {
    const p = this.p;
    const items: [number, number][] = [
      [p.lamellaAmp * (p.lamellaFreq > 0 ? 1 : 0), this.attLam],
      [p.segmentDepth * p.thickness * 1000 * (p.segmentFreq > 0 ? 1 : 0), this.attSeg],
      [p.striationAmp * (p.striationFreq > 0 ? 1 : 0), this.attStr],
      [p.microNoise, this.attNoise],
      [p.crackDensity > 0 ? p.crackDepth * 1000 : 0, this.attCrack],
    ];
    let wsum = 0;
    let lost = 0;
    for (const [w, a] of items) {
      wsum += w;
      lost += w * (1 - a);
    }
    return wsum > 0 ? lost / wsum : 0;
  }

  longi(s: number, micro: boolean, out: Longi): Longi {
    const p = this.p;
    const L = p.length;
    const u = Math.min(1, Math.max(0, s / L));
    const mW = p.widthStart + (p.widthEnd - p.widthStart) * u;
    const mT = p.thicknessStart + (p.thicknessEnd - p.thicknessStart) * u;
    let neckF = 1;
    if (p.neck > 0 && this.links.length > 0) {
      let acc = 0;
      for (const sk of this.links) {
        const z = (s - sk) / this.linkSigma;
        acc += Math.exp(-z * z);
      }
      neckF = Math.max(0.08, 1 - p.neck * Math.min(1, acc));
    }
    let halfW = 0.5 * p.width * mW * neckF;
    if (micro && p.macroNoise > 0) halfW *= 1 + p.macroNoise * (0.05 * this.noise.noise1(s / Math.max(0.1, p.macroNoiseScale) + 901.3) - 0.04 * Math.abs(this.noise.noise1(s / Math.max(0.1, 0.2 * p.macroNoiseScale) + 977.1)));
    out.s = s;
    out.halfW = halfW;
    out.tBase = p.thickness * mT * Math.sqrt(neckF);
    out.xA = -halfW;
    out.xB = halfW;
    out.neck = 0;
    if (micro) {
      let cA = this.attCrack > 0 ? this.cracksA.at(s) * this.attCrack : 0;
      let cB = this.attCrack > 0 ? this.cracksB.at(s) * this.attCrack : 0;
      const local = Math.min(1, halfW / (0.5 * p.width));
      const lim = 0.42 * 2 * halfW;
      cA = Math.min(cA * local, lim);
      cB = Math.min(cB * local, lim);
      out.crackA = cA;
      out.crackB = cB;
      const dref = Math.max(p.crackDepth, 1e-6);
      out.torn = this.feather;
      out.tearA = Math.min(1, cA / dref);
      out.tearB = Math.min(1, cB / dref);
      if (this.feather > 0) {
        const a = 0.3 * this.feather * out.tBase;
        const sc = Math.max(0.1, 2.5 * p.thickness);
        out.liftA = a * this.noise.fbm1(s / sc + 137.9, 2);
        out.liftB = a * this.noise.fbm1(s / sc + 283.1, 2);
        out.thinA = 0.5 + 0.5 * this.noise.fbm1(s / (1.6 * sc) + 337.7, 3);
        out.thinB = 0.5 + 0.5 * this.noise.fbm1(s / (1.6 * sc) + 389.3, 3);
      } else {
        out.liftA = 0;
        out.liftB = 0;
      }
      out.wav =
        p.wavinessFreq > 0
          ? (p.wavinessAmp / 1000) *
            this.attWav *
            Math.sin(TAU * p.wavinessFreq * s + this.wavPhase) *
            (0.7 + 0.3 * this.noise.noise1(s * p.wavinessFreq * 0.5 + 21.7))
          : 0;
      const burr = p.burr / 1000;
      out.burrA = burr > 0 && (p.burrSide === 'A' || p.burrSide === 'deux') ? burr * (0.55 + 0.45 * this.noise.noise1(s / 0.35 + 31.1)) : 0;
      out.burrB = burr > 0 && (p.burrSide === 'B' || p.burrSide === 'deux') ? burr * (0.55 + 0.45 * this.noise.noise1(s / 0.35 + 57.9)) : 0;
      out.segPhase = p.segmentFreq > 0 ? s * p.segmentFreq + 0.3 * this.noise.noise1(s * p.segmentFreq * 0.23 + 3.3) : 0;
    } else {
      out.crackA = 0;
      out.crackB = 0;
      out.torn = 0;
      out.tearA = 0;
      out.tearB = 0;
      out.liftA = 0;
      out.liftB = 0;
      out.wav = 0;
      out.burrA = 0;
      out.burrB = 0;
      out.segPhase = 0;
    }
    return out;
  }

  /**
   * Lamelles de cisaillement (0 = creux, ~1 = sommet) : bourrelets arrondis séparés par des sillons
   * vifs, chacun avec sa propre hauteur, variable sur la largeur (certains s'éteignent en
   * chemin), au tracé irrégulier et cintré par le frottement des bords.
   */
  private lamella(s: number, xi: number, halfW: number): number {
    const p = this.p;
    const n = this.noise;
    const f = p.lamellaFreq;
    const irr = p.lamellaIrregularity;
    const u =
      f * (s + 0.22 * halfW * xi * xi) +
      irr * (1.1 * n.noise2(s * f * 0.13 + 3.1, xi * 1.3 + 71.3) + 0.3 * n.noise2(s * f * 0.45 + 19.7, xi * 3.3 + 23.9));
    const k = Math.floor(u);
    const fr = u - k;
    const a = 0.66;
    const t = fr < a ? fr / a - 1 : (fr - a) / (1 - a);
    const lump = 1 - t * t;
    const sine = 0.5 - 0.5 * Math.cos(TAU * fr);
    const blend = Math.min(1, Math.max(0, (this.sppLam - 3) / 4));
    const h = Math.min(1.35, Math.max(0.06, 0.78 + irr * (0.75 * n.noise2(k * 0.731 + 17.3, xi * 1.7 + 5.1) + 0.4 * n.noise1(s * f * 0.07 + 77.7))));
    return h * (sine + (lump - sine) * blend);
  }

  /** Épaisseur de la section au paramètre latéral ξ, sans micro-reliefs ni déchirures. */
  private smoothThickness(l: Longi, xi: number): number {
    const p = this.p;
    const t = l.tBase * (1 + p.taper * xi) * (1 - p.edgeThinning * xi * xi * xi * xi);
    return l.neck > 0 ? t * (1 - l.neck * (0.75 + 0.5 * this.noise.noise1(xi * 3.7 + 211.3))) : t;
  }

  /** Ordonnée d'une face au paramètre latéral ξ ∈ [-1, 1] (position réelle dans la largeur). */
  faceY(l: Longi, xi: number, libre: boolean, micro: boolean): number {
    const p = this.p;
    let t = this.smoothThickness(l, xi);
    if (micro && p.thicknessNoise > 0) {
      t *= 1 + p.thicknessNoise * this.noise.noise2(l.s / Math.max(0.2, 2 * p.width) + 13.7, xi * 0.9 + 33.3);
    }
    t = Math.max(t, 1e-4);
    // Cambrure : mélange arc / V, nulle aux bords
    let mid = 0;
    if (p.camber !== 0) {
      const arc = 1 - xi * xi;
      const eps = 0.08;
      const v1 = 1 + eps - Math.sqrt(1 + eps * eps);
      const v = (1 + eps - Math.sqrt(xi * xi + eps * eps) - v1) / (1 - v1);
      mid = p.camber * (arc + (v - arc) * p.camberShape);
    }
    const x = xi * l.halfW;
    let edge = 0;
    if (l.torn > 0) {
      // Lèvres déchirées : la matière s'étire et s'amincit vers le bord réel, puis se soulève.
      const inv = 1 / this.featherLen;
      const wA = Math.exp(-Math.max(0, x - l.xA) * inv);
      const wB = Math.exp(-Math.max(0, l.xB - x) * inv);
      t *= 1 - l.torn * (wA * lip(l.thinA, l.tearA) + wB * lip(l.thinB, l.tearB));
      mid += wA * l.liftA + wB * l.liftB;
      edge = Math.max(wA, wB);
    }
    if (!micro) return libre ? mid + t / 2 : mid - t / 2;
    mid += l.wav * (1 + 0.2 * xi);
    if (!libre) {
      // Face de coupe, laminée contre l'outil : stries continues dans le sens de l'écoulement.
      let dc = 0;
      if (p.striationAmp > 0 && p.striationFreq > 0 && this.attStr > 0) {
        const n = this.noise;
        const v = x * p.striationFreq;
        const a = n.noise2(v + 5.5, l.s * 0.07 + 9.1);
        const b = n.noise2(v * 0.37 + 51.5, l.s * 0.04 + 3.7);
        const att2 = smoothstep(2, 4, 1 / (2.7 * p.striationFreq * this.hw));
        const c = att2 > 0 ? att2 * n.noise2(v * 2.7 + 87.1, l.s * 0.13 + 61.9) : 0;
        // Quelques sillons nettement plus marqués que les autres (grains arrachés à l'arête).
        const deep = Math.max(0, a - 0.35);
        dc += (p.striationAmp / 1000) * this.attStr * (0.9 * a + 0.8 * b + 0.45 * c + 2.6 * deep * deep);
      }
      dc += this.rakeNoise(l.s, x);
      dc = Math.max(-0.25 * t, Math.min(0.25 * t, dc));
      return mid - t / 2 - dc;
    }
    let y = mid + t / 2;
    if (p.segmentDepth > 0 && p.segmentFreq > 0 && this.attSeg > 0) {
      const u = l.segPhase + 0.12 * xi;
      const fr = u - Math.floor(u);
      const a = 0.55 + 0.4 * p.segmentSharpness;
      const tri = fr < a ? fr / a : (1 - fr) / (1 - a);
      const sine = 0.5 - 0.5 * Math.cos(TAU * fr);
      const blend = Math.min(1, Math.max(0, (this.sppSeg - 3) / 6));
      const prof = sine + (tri - sine) * blend;
      y -= p.segmentDepth * this.attSeg * t * (1 - prof);
    }
    let dl = 0;
    if (p.lamellaAmp > 0 && p.lamellaFreq > 0 && this.attLam > 0) {
      // La hauteur des lamelles suit l'épaisseur locale : elles s'effacent dans les parties minces.
      const thin = Math.min(1, l.tBase / p.thickness);
      dl += (p.lamellaAmp / 1000) * thin * this.attLam * (1 + 0.5 * edge) * (this.lamella(l.s, xi, l.halfW) - 0.5);
    }
    dl += this.surfNoise(l.s, x);
    if (l.burrB > 0 && xi > 0.6) {
      const k = smoothstep(0.65, 1, xi);
      dl += l.burrB * k * k;
    }
    if (l.burrA > 0 && xi < -0.6) {
      const k = smoothstep(0.65, 1, -xi);
      dl += l.burrA * k * k;
    }
    dl = Math.max(-0.3 * t, dl);
    y += dl;
    // Épaisseur minimale garantie
    return Math.max(y, mid - t / 2 + 0.3 * t);
  }

  /** Rugosité de la face libre, granuleuse. */
  private surfNoise(s: number, x: number): number {
    const p = this.p;
    if (p.microNoise <= 0 || this.attNoise <= 0) return 0;
    const sc = Math.max(1e-3, p.microNoiseScale);
    const a = s / sc;
    const b = x / sc;
    return (p.microNoise / 1000) * this.attNoise * this.noise.fbm2(0.8 * a + 0.6 * b + 173.3, -0.6 * a + 0.8 * b + 215, 2);
  }

  /** Rugosité de la face de coupe : même grain, étiré par le frottement et bien plus faible. */
  private rakeNoise(s: number, x: number): number {
    const p = this.p;
    if (p.microNoise <= 0 || this.attRake <= 0) return 0;
    const sc = Math.max(1e-3, p.microNoiseScale);
    return 0.35 * (p.microNoise / 1000) * this.attRake * this.noise.noise2(s / (14 * sc) + 7.7, x / sc + 41.7);
  }

  /**
   * Bords de la surface de dépliage, calés sur les bords réels (`real`, `from`) : mêmes
   * positions dans la largeur et mêmes lèvres, sans relief. La texture ne s'étire donc pas au bord
   * des entailles.
   */
  smoothEdges(l: Longi, real: Longi, from: Edges, out: Edges): Edges {
    l.halfW = real.halfW;
    l.xA = real.xA;
    l.xB = real.xB;
    l.torn = real.torn;
    l.tearA = real.tearA;
    l.tearB = real.tearB;
    l.liftA = real.liftA;
    l.liftB = real.liftB;
    l.thinA = real.thinA;
    l.thinB = real.thinB;
    l.neck = real.neck;
    Object.assign(out, from);
    out.ycA = this.faceY(l, from.xAin / l.halfW, false, false);
    out.ylA = this.faceY(l, from.xAin / l.halfW, true, false);
    out.ycB = this.faceY(l, from.xBin / l.halfW, false, false);
    out.ylB = this.faceY(l, from.xBin / l.halfW, true, false);
    return out;
  }

  edges(l: Longi, micro: boolean, out: Edges): Edges {
    const p = this.p;
    const W = l.halfW;
    let cutA = l.crackA;
    let cutB = l.crackB;
    // Là où le copeau se rétrécit (pointe, liaison), les dents de ses bords rapetissent avec lui.
    const sc0 = Math.min(1, W / (0.5 * p.width));
    if (micro && this.ragged > 0) {
      // Bord déchiqueté : petites dents irrégulières entre les entailles.
      const sc = this.raggedScale;
      cutA += sc0 * this.ragged * (0.5 + 0.5 * this.noise.fbm1(l.s / sc + 613.7, 3));
      cutB += sc0 * this.ragged * (0.5 + 0.5 * this.noise.fbm1(l.s / sc + 719.3, 3));
    }
    if (micro && this.tooth > 0) {
      // Chaque lamelle se termine par une languette : le bord recule dans les sillons.
      // Par endroits seulement : ailleurs, le bord a été lissé ou arraché d'un bloc.
      const g = this.noise;
      const zA = Math.max(0, 0.55 + 1.3 * g.noise1(l.s / 0.7 + 451.3));
      const zB = Math.max(0, 0.55 + 1.3 * g.noise1(l.s / 0.7 + 523.9));
      cutA += sc0 * this.tooth * zA * Math.max(0, 1 - this.lamella(l.s, -1, W));
      cutB += sc0 * this.tooth * zB * Math.max(0, 1 - this.lamella(l.s, 1, W));
    }
    const xA = -W + Math.min(cutA, 0.84 * W);
    const xB = W - Math.min(cutB, 0.84 * W);
    l.xA = xA;
    l.xB = xB;
    const xiA = xA / W;
    const xiB = xB / W;
    const thin = micro ? this.feather : 0;
    const hhA = Math.max(0.5 * this.smoothThickness(l, xiA) * (1 - thin * lip(l.thinA, l.tearA)), 1e-5);
    const hhB = Math.max(0.5 * this.smoothThickness(l, xiB) * (1 - thin * lip(l.thinB, l.tearB)), 1e-5);
    const k = 0.04 + 0.96 * p.edgeRoundness;
    const lim = 0.45 * Math.max(1e-4, (xB - xA) / 2);
    out.dA = Math.min(k * hhA, lim);
    out.dB = Math.min(k * hhB, lim);
    out.xAin = xA + out.dA;
    out.xBin = xB - out.dB;
    out.ycA = this.faceY(l, out.xAin / W, false, micro);
    out.ylA = this.faceY(l, out.xAin / W, true, micro);
    out.ycB = this.faceY(l, out.xBin / W, false, micro);
    out.ylB = this.faceY(l, out.xBin / W, true, micro);
    // Le retrait d'un bord est absorbé près de ce bord : une entaille ne déforme pas toute la
    // largeur. L'exposant garde des colonnes ordonnées même pour une entaille profonde.
    out.DA = out.xAin + W;
    out.DB = W - out.xBin;
    out.eA = Math.min(4, Math.max(1, (0.8 * W) / out.DA));
    out.eB = Math.min(4, Math.max(1, (0.8 * W) / out.DB));
    return out;
  }

  /** Abscisse (mm) dans la largeur de la colonne de paramètre ξ ∈ [-1, 1]. */
  private columnX(l: Longi, e: Edges, xi: number): number {
    const q = xi * xi;
    if (xi < 0) return l.halfW * xi + e.DA * (e.eA === 4 ? q * q : Math.pow(-xi, e.eA));
    return l.halfW * xi - e.DB * (e.eB === 4 ? q * q : Math.pow(xi, e.eB));
  }

  /** Point j du périmètre → (x, y). Écrit dans out[o], out[o + 1]. */
  point(l: Longi, e: Edges, j: number, micro: boolean, out: Float64Array, o: number): void {
    const nW = this.nW;
    const nE = this.nE;
    const inFace = j < nW ? 0 : j >= nW + nE && j < 2 * nW + nE ? 1 : -1;
    if (inFace >= 0) {
      const k = inFace === 0 ? j : j - nW - nE;
      const xi = inFace === 0 ? -1 + (2 * k) / nW : 1 - (2 * k) / nW;
      const x = this.columnX(l, e, xi);
      out[o] = x;
      out[o + 1] = this.faceY(l, x / l.halfW, inFace === 1, micro);
      return;
    }
    // Flancs : du bord d'une face à l'autre, arrondis, granuleux quand le bord est déchiré.
    const isB = j < nW + nE;
    const b = isB ? j - nW : j - 2 * nW - nE;
    const x0 = isB ? e.xBin : e.xAin;
    const d = isB ? e.dB : e.dA;
    const yc = isB ? e.ycB : e.ycA;
    const yl = isB ? e.ylB : e.ylA;
    const v = isB ? b / nE : 1 - b / nE;
    if (b === 0) {
      out[o] = x0;
      out[o + 1] = isB ? yc : yl;
      return;
    }
    const a = -Math.PI / 2 + Math.PI * v;
    let bulge = 1;
    let shift = 0;
    if (this.flankRough > 0) {
      const sc = 0.4 * this.p.thickness;
      const w = 4 * v * (1 - v);
      const q = isB ? 401.3 : 557.9;
      // Grain fin, aligné en travers du bord comme les traces de déchirement.
      const g = this.noise.noise2(l.s / sc + q, v * 2.3 + 11.9) + 0.8 * this.noise.noise2((2.9 * l.s) / sc + q + 60.1, v * 1.2 + 47.7);
      bulge += 0.9 * this.flankRough * w * g;
      // La surface de dépliage suit ce grain dans la largeur : la texture ne s'y étire pas.
      if (micro) shift = 0.12 * this.flankRough * w * (yl - yc) * this.noise.noise2(l.s / (2.2 * sc) + (isB ? 91.7 : 33.1), v * 1.7 + 71.9);
    }
    const dx = d * Math.max(0.4, bulge) * Math.cos(a);
    out[o] = isB ? x0 + dx : x0 - dx;
    out[o + 1] = (yc + yl) / 2 + ((yl - yc) / 2) * Math.sin(a) + shift;
  }

  /** Paramètre latéral d'un point du périmètre (pour la cassure des extrémités). */
  lateral(j: number): number {
    const nW = this.nW;
    const nE = this.nE;
    if (j < nW) return -1 + (2 * j) / nW;
    if (j < nW + nE) return 1;
    if (j < 2 * nW + nE) return 1 - (2 * (j - nW - nE)) / nW;
    return -1;
  }

  /** Position dans l'épaisseur d'un point du périmètre : 0 = face de coupe, 1 = face libre. */
  through(j: number): number {
    const nW = this.nW;
    const nE = this.nE;
    if (j < nW) return 0;
    if (j < nW + nE) return (j - nW) / nE;
    if (j < 2 * nW + nE) return 1;
    return 1 - (j - 2 * nW - nE) / nE;
  }
}

/** Détermine la discrétisation (anneaux, segments) selon la qualité et le budget. */
function resolveResolution(p: ChipParams, d: ShapeDerived, q: QualitySettings, crackHw: number) {
  const L = p.length;
  const turns = L / (TAU * Math.sqrt(d.R0 * d.R0 + d.c * d.c));
  let Ns = Math.max(8, Math.ceil(L * q.densityAlong), Math.ceil(turns * q.ringsPerTurn));
  if (d.kappaTangle > 0) Ns = Math.max(Ns, Math.ceil(L * d.kappaTangle * 10));
  if (p.linkedSegments > 1) Ns = Math.max(Ns, Math.round(p.linkedSegments) * 16);
  let nW = Math.max(4, q.widthSegments);
  const nE = Math.min(24, Math.max(3, q.thicknessSegments));
  if (q.resolveMicro) {
    let fAlong = 0;
    if (p.lamellaAmp > 0) fAlong = Math.max(fAlong, p.lamellaFreq);
    if (p.segmentDepth > 0) fAlong = Math.max(fAlong, p.segmentFreq);
    if (p.wavinessAmp > 0) fAlong = Math.max(fAlong, p.wavinessFreq);
    if (p.microNoise > 0) fAlong = Math.max(fAlong, 0.5 / Math.max(1e-3, p.microNoiseScale));
    let NsMicro = Math.ceil(L * fAlong * q.microSamples);
    if (crackHw > 0) NsMicro = Math.max(NsMicro, Math.ceil((L / crackHw) * 1.5));
    Ns = Math.max(Ns, NsMicro);
    let fAcross = 0;
    if (p.striationAmp > 0) fAcross = Math.max(fAcross, p.striationFreq);
    if (p.microNoise > 0) fAcross = Math.max(fAcross, 0.5 / Math.max(1e-3, p.microNoiseScale));
    nW = Math.max(nW, Math.ceil(p.width * Math.max(p.widthStart, p.widthEnd, 1) * fAcross * (q.microSamples - 1)));
  }
  nW = Math.min(160, nW + (nW % 2));
  // Budget trop court : la largeur cède d'abord, juste ce qu'il faut et jusqu'à son minimum, car les
  // lamelles et les entailles se jouent dans la longueur ; ensuite seulement le nombre d'anneaux.
  const nWMin = Math.min(nW, Math.max(4, q.widthSegments + (q.widthSegments % 2)));
  if (Ns + 1 > Math.floor(q.maxVertices / (2 * nW + 2 * nE))) {
    const fit = 2 * Math.floor((q.maxVertices / (Ns + 1) - 2 * nE) / 4);
    nW = Math.min(nW, Math.max(nWMin, fit));
  }
  const M = 2 * nW + 2 * nE;
  Ns = Math.max(8, Math.min(Ns, Math.floor(q.maxVertices / M) - 1));
  return { Ns, nW, nE, M, turns };
}

/** Décomposition propre d'une matrice 3×3 symétrique (Jacobi). Retourne valeurs et vecteurs (colonnes). */
function eigenSym3(a: number[]): { values: number[]; vectors: number[] } {
  const A = a.slice();
  const V = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let sweep = 0; sweep < 30; sweep++) {
    const off = Math.abs(A[1]) + Math.abs(A[2]) + Math.abs(A[5]);
    if (off < 1e-14) break;
    for (const [pI, qI] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ]) {
      const apq = A[pI * 3 + qI];
      if (Math.abs(apq) < 1e-18) continue;
      const app = A[pI * 3 + pI];
      const aqq = A[qI * 3 + qI];
      const theta = (aqq - app) / (2 * apq);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = A[k * 3 + pI];
        const akq = A[k * 3 + qI];
        A[k * 3 + pI] = c * akp - s * akq;
        A[k * 3 + qI] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = A[pI * 3 + k];
        const aqk = A[qI * 3 + k];
        A[pI * 3 + k] = c * apk - s * aqk;
        A[qI * 3 + k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = V[k * 3 + pI];
        const vkq = V[k * 3 + qI];
        V[k * 3 + pI] = c * vkp - s * vkq;
        V[k * 3 + qI] = s * vkp + c * vkq;
      }
    }
  }
  return { values: [A[0], A[4], A[8]], vectors: V };
}

/**
 * Repère local « posé » : centroïde à l'origine, plus grande dimension sur X,
 * plus petite sur Y (le copeau repose à plat sur la grille).
 */
function computePlacement(sp: Spine): { c: number[]; R: number[] } {
  const n = sp.n + 1;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (let i = 0; i < n; i++) {
    cx += sp.X[i * 3];
    cy += sp.X[i * 3 + 1];
    cz += sp.X[i * 3 + 2];
  }
  cx /= n;
  cy /= n;
  cz /= n;
  const C = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const x = sp.X[i * 3] - cx;
    const y = sp.X[i * 3 + 1] - cy;
    const z = sp.X[i * 3 + 2] - cz;
    C[0] += x * x;
    C[1] += x * y;
    C[2] += x * z;
    C[4] += y * y;
    C[5] += y * z;
    C[8] += z * z;
  }
  C[3] = C[1];
  C[6] = C[2];
  C[7] = C[5];
  const { values, vectors } = eigenSym3(C);
  const order = [0, 1, 2].sort((a, b) => values[b] - values[a]);
  const col = (k: number) => [vectors[k], vectors[3 + k], vectors[6 + k]];
  const ex = col(order[0]);
  const ey = col(order[2]);
  // Signe déterministe : le début de la fibre côté -X, la normale initiale vers +Y.
  const x0 = sp.X[0] - cx;
  const y0 = sp.X[1] - cy;
  const z0 = sp.X[2] - cz;
  if (ex[0] * x0 + ex[1] * y0 + ex[2] * z0 > 0) for (let k = 0; k < 3; k++) ex[k] = -ex[k];
  if (ey[0] * sp.N[0] + ey[1] * sp.N[1] + ey[2] * sp.N[2] < 0) for (let k = 0; k < 3; k++) ey[k] = -ey[k];
  // ez = ex × ey (repère direct)
  const ez = [ex[1] * ey[2] - ex[2] * ey[1], ex[2] * ey[0] - ex[0] * ey[2], ex[0] * ey[1] - ex[1] * ey[0]];
  // Lignes de la matrice : coordonnées locales = R · (p - c)
  return { c: [cx, cy, cz], R: [...ex, ...ey, ...ez] };
}

function applyPlacement(arr: Float64Array, pl: { c: number[]; R: number[] }): void {
  const R = pl.R;
  for (let i = 0; i < arr.length; i += 3) {
    const x = arr[i] - pl.c[0];
    const y = arr[i + 1] - pl.c[1];
    const z = arr[i + 2] - pl.c[2];
    arr[i] = R[0] * x + R[1] * y + R[2] * z;
    arr[i + 1] = R[3] * x + R[4] * y + R[5] * z;
    arr[i + 2] = R[6] * x + R[7] * y + R[8] * z;
  }
}

/** Grille de Coons (nW + 1) × (nE + 1) bordée par le périmètre d'un anneau (stride `dim`). */
function coons(ring: Float64Array, ro: number, nW: number, nE: number, dim: number): Float64Array {
  const M = 2 * nW + 2 * nE;
  const g = new Float64Array((nW + 1) * (nE + 1) * dim);
  const P = (j: number, k: number) => ring[ro + (((j % M) + M) % M) * dim + k];
  const bottom = (a: number, k: number) => P(a, k);
  const right = (b: number, k: number) => P(nW + b, k);
  const top = (a: number, k: number) => P(2 * nW + nE - a, k);
  const left = (b: number, k: number) => P(M - b, k);
  for (let a = 0; a <= nW; a++) {
    const u = a / nW;
    for (let b = 0; b <= nE; b++) {
      const v = b / nE;
      const o = (a * (nE + 1) + b) * dim;
      for (let k = 0; k < dim; k++) {
        let val: number;
        if (b === 0) val = bottom(a, k);
        else if (b === nE) val = top(a, k);
        else if (a === 0) val = left(b, k);
        else if (a === nW) val = right(b, k);
        else {
          val =
            (1 - v) * bottom(a, k) +
            v * top(a, k) +
            (1 - u) * left(b, k) +
            u * right(b, k) -
            ((1 - u) * (1 - v) * bottom(0, k) + u * (1 - v) * bottom(nW, k) + (1 - u) * v * top(0, k) + u * v * top(nW, k));
        }
        g[o + k] = val;
      }
    }
  }
  return g;
}

/** Normale (unitaire) d'un anneau fermé, par la méthode de Newell. */
function capRing(ring: Float64Array, o: number, M: number): [number, number, number] {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let j = 0; j < M; j++) {
    const a = o + j * 3;
    const b = o + ((j + 1) % M) * 3;
    nx += (ring[a + 1] - ring[b + 1]) * (ring[a + 2] + ring[b + 2]);
    ny += (ring[a + 2] - ring[b + 2]) * (ring[a] + ring[b]);
    nz += (ring[a] - ring[b]) * (ring[a + 1] + ring[b + 1]);
  }
  const l = len3(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

/**
 * Relief grenu d'une face de rupture : déplacement des points intérieurs du carreau le long de sa
 * normale, nul au contour (partagé avec les autres faces).
 */
function roughenCap(g: Float64Array, n: [number, number, number], nW: number, nE: number, noise: Noise, amp: number, hw: number, off: number): void {
  for (let a = 1; a < nW; a++) {
    for (let b = 1; b < nE; b++) {
      const v = b / nE;
      const w = Math.min(1, 5 * v * (1 - v)) * Math.min(1, a / 2, (nW - a) / 2);
      // Coordonnées en mailles : le grain le plus fin suit la résolution disponible.
      const x = (a * hw) / Math.max(2.2 * hw, 0.05);
      const d = amp * w * (0.65 * noise.noise2(x + off + 501.7, v * 2.1 + 13.7) + 0.35 * noise.noise2(2.3 * x + off + 733.1, v * 3.4 + 29.9));
      const o = (a * (nE + 1) + b) * 3;
      g[o] += d * n[0];
      g[o + 1] += d * n[1];
      g[o + 2] += d * n[2];
    }
  }
}

function signedVolume(grid: Omit<ChipGrid, 'flip' | 'colliders' | 'info'>): number {
  const { rings, nW, nE, M, pos, cap0, cap1 } = grid;
  let vol = 0;
  const tri = (a: Float64Array, ia: number, b: Float64Array, ib: number, c: Float64Array, ic: number) => {
    vol +=
      a[ia] * (b[ib + 1] * c[ic + 2] - b[ib + 2] * c[ic + 1]) -
      a[ia + 1] * (b[ib] * c[ic + 2] - b[ib + 2] * c[ic]) +
      a[ia + 2] * (b[ib] * c[ic + 1] - b[ib + 1] * c[ic]);
  };
  for (let i = 0; i < rings - 1; i++) {
    for (let j = 0; j < M; j++) {
      const j1 = (j + 1) % M;
      const a = (i * M + j) * 3;
      const b = ((i + 1) * M + j) * 3;
      const c = ((i + 1) * M + j1) * 3;
      const d = (i * M + j1) * 3;
      tri(pos, a, pos, b, pos, c);
      tri(pos, a, pos, c, pos, d);
    }
  }
  const capVol = (g: Float64Array, reverse: boolean) => {
    for (let a = 0; a < nW; a++) {
      for (let b = 0; b < nE; b++) {
        const i00 = (a * (nE + 1) + b) * 3;
        const i10 = ((a + 1) * (nE + 1) + b) * 3;
        const i11 = ((a + 1) * (nE + 1) + b + 1) * 3;
        const i01 = (a * (nE + 1) + b + 1) * 3;
        if (!reverse) {
          tri(g, i00, g, i10, g, i11);
          tri(g, i00, g, i11, g, i01);
        } else {
          tri(g, i00, g, i01, g, i11);
          tri(g, i00, g, i11, g, i10);
        }
      }
    }
  };
  capVol(cap0, false);
  capVol(cap1, true);
  return vol / 6;
}

/** Largeur moyenne des entailles (demi-largeur, mm ; 0 sans entaille) : elle impose la densité du maillage. */
function crackHalfWidth(probe: SectionEval): number {
  const hw = Math.min(probe.cracksA.meanHalfWidth || Infinity, probe.cracksB.meanHalfWidth || Infinity);
  return Number.isFinite(hw) ? hw : 0;
}

/** Dimensions de la grille d'un copeau, sans la construire. */
export function gridSize(p: ChipParams, seed: number, q: QualitySettings): { rings: number; nW: number; nE: number } {
  const { Ns, nW, nE } = resolveResolution(p, deriveShape(p), q, crackHalfWidth(new SectionEval(p, seed, [], 4, 3)));
  return { rings: Ns + 1, nW, nE };
}

/**
 * Prévision, sans construire le copeau : sommets du maillage et part des micro-reliefs que la
 * résolution ne pourra pas porter (0 = tout est rendu, 1 = tout est lissé).
 */
export function estimateDetail(p: ChipParams, seed: number, q: QualitySettings): { vertices: number; loss: number } {
  const probe = new SectionEval(p, seed, [], 4, 3);
  const { Ns, nW, nE, M } = resolveResolution(p, deriveShape(p), q, crackHalfWidth(probe));
  probe.setResolution(p.length / Ns, (p.width * Math.max(p.widthStart, p.widthEnd, 1)) / nW);
  return { vertices: (Ns + 1) * M + 2 * (nW - 1) * (nE - 1), loss: probe.microAttenuation() };
}

function spineStepCount(p: ChipParams, d: ShapeDerived): number {
  const ds = Math.min(0.25, 0.08 * d.Rmin + 0.02, 0.25 * p.width + 0.01, p.length / 64);
  return Math.min(400_000, Math.max(64, Math.ceil(p.length / ds)));
}

/** Génère la grille complète d'un copeau. */
export function buildChipGrid(p: ChipParams, seed: number, q: QualitySettings): ChipGrid {
  const d = deriveShape(p);
  const L = p.length;

  // Entailles générées avant la résolution (leur largeur impose la densité)
  const probe = new SectionEval(p, seed, [], 4, 3);
  const res = resolveResolution(p, d, q, crackHalfWidth(probe));
  const { Ns, nW, nE, M } = res;
  const rings = Ns + 1;

  // Pas d'intégration indépendant de la qualité : l'aperçu et l'export ont exactement la même fibre.
  const spineSteps = spineStepCount(p, d);
  let spine = buildSpine(p, d, seed, spineSteps);
  let relax = p.avoidOverlap ? relaxSpine(spine, p, RELAX_BUDGET) : null;
  // Configuration bloquée (rare) : croissance rejouée avec un réglage d'évitement alternatif,
  // déterministe ; la meilleure fibre est retenue.
  for (let variant = 1; relax && relax.residual > 0 && variant <= RELAX_VARIANTS; variant++) {
    const alt = buildSpine(p, d, seed, spineSteps, variant);
    const r = relaxSpine(alt, p, RELAX_BUDGET);
    if (r.residual < relax.residual) {
      spine = alt;
      relax = r;
    }
  }
  const sec = new SectionEval(p, seed, spine.links, nW, nE);
  const hs = L / Ns;
  sec.setResolution(hs, (p.width * Math.max(p.widthStart, p.widthEnd, 1)) / nW);

  // Cassure des extrémités : décalages longitudinaux dépendant de la position sur le pourtour.
  // Rupture ductile : contour déchiqueté à plusieurs échelles, plan de cisaillement incliné à
  // travers l'épaisseur, section amincie (striction) juste avant la rupture.
  const breakNoise = new Noise(seed ^ 0x3c6ef372);
  const brk = p.endBreak * p.width;
  const hwRes = (p.width * Math.max(p.widthStart, p.widthEnd, 1)) / nW;
  const slant0 = (breakNoise.noise1(0.37) > 0 ? 1 : -1) * 0.12;
  const slant1 = (breakNoise.noise1(5.71) > 0 ? 1 : -1) * 0.12;
  const shear = Math.min(0.9 * p.thickness * p.endBreak, 0.12 * L);
  const zone = Math.min(0.35 * L, Math.max(4 * (0.42 * brk + shear), 1.5 * p.width));
  const dMax = zone / 2;
  const delta0 = new Float64Array(M);
  const delta1 = new Float64Array(M);
  // Dents du contour : seules les échelles que la largeur du maillage peut représenter.
  const attJag = smoothstep(1.2, 2.5, p.width / 12 / hwRes);
  const attFine = smoothstep(1.2, 2.5, p.width / 34 / hwRes);
  const jag = (xi: number, v: number, off: number) =>
    (0.05 + 0.09 * Math.abs(breakNoise.noise1(xi * 2.3 + off + 19.9))) * attJag * (Math.abs(breakNoise.noise2(xi * 6 + off, v * 0.8 + 3.3)) + 0.5 * breakNoise.noise2(xi * 6.7 + off + 40.1, v * 0.8 + 8.9)) +
    0.05 * attFine * breakNoise.noise2(xi * 17 + off + 80.7, v * 1.6 + 5.7);
  for (let j = 0; j < M; j++) {
    const xi = sec.lateral(j);
    const v = sec.through(j);
    const sh0 = shear * (0.7 + 0.6 * breakNoise.noise1(xi * 2.1 + 301.7)) * (slant0 > 0 ? v : 1 - v);
    const sh1 = shear * (0.7 + 0.6 * breakNoise.noise1(xi * 2.1 + 377.9)) * (slant1 > 0 ? v : 1 - v);
    delta0[j] = Math.min(dMax, brk * (0.18 * (1 + breakNoise.fbm1(xi * 1.7 + 11.1, 2)) + slant0 * (1 + xi) + jag(xi, v, 11.1)) + sh0);
    delta1[j] = Math.min(dMax, brk * (0.18 * (1 + breakNoise.fbm1(xi * 1.7 + 47.3, 2)) + slant1 * (1 - xi) + jag(xi, v, 147.3)) + sh1);
    delta0[j] = Math.max(0, delta0[j]);
    delta1[j] = Math.max(0, delta1[j]);
  }
  // Striction : amincissement sur environ une épaisseur avant la rupture.
  const neckAmp = brk > 0 ? 0.42 * p.endBreak : 0;
  const neckLen = Math.min(0.9 * p.thickness, 0.05 * L);

  const pos = new Float64Array(rings * M * 3);
  const base = new Float64Array(rings * M * 3);
  const sec0 = new Float64Array(M * 2);
  const sec1 = new Float64Array(M * 2);
  const xy = new Float64Array(2);
  const xyb = new Float64Array(2);
  const fr: FrameSample = newFrame();
  const l = newLongi();
  const lb = newLongi();
  const e = newEdges();
  const eb = newEdges();

  const tf = temperActive(p) ? new TemperField(p, seed, nW, nE) : null;
  const tLevel = tf ? new Float32Array(rings * M) : null;

  for (let i = 0; i < rings; i++) {
    const si = (i / Ns) * L;
    const inZone = brk > 0 && (si < zone || si > L - zone);
    const dEnd = Math.min(si, L - si);
    const neck = neckAmp > 0 && dEnd < 7 * neckLen ? neckAmp * Math.exp(-dEnd / neckLen) : 0;
    if (!inZone) {
      sec.longi(si, true, l);
      sec.longi(si, false, lb);
      sec.edges(l, true, e);
      sec.smoothEdges(lb, l, e, eb);
      sampleSpine(spine, si, fr);
    }
    for (let j = 0; j < M; j++) {
      let sv = si;
      if (inZone) {
        const s = si + delta0[j] * (1 - smoothstep(0, zone, si)) - delta1[j] * smoothstep(L - zone, L, si);
        sec.longi(s, true, l);
        sec.longi(s, false, lb);
        l.neck = neck;
        sec.edges(l, true, e);
        sec.smoothEdges(lb, l, e, eb);
        sampleSpine(spine, s, fr);
        sv = s;
      }
      if (tf && tLevel) tLevel[i * M + j] = tf.level(sv, j);
      sec.point(l, e, j, true, xy, 0);
      sec.point(lb, eb, j, false, xyb, 0);
      const o = (i * M + j) * 3;
      pos[o] = fr.x + xy[0] * fr.wx + xy[1] * fr.hx;
      pos[o + 1] = fr.y + xy[0] * fr.wy + xy[1] * fr.hy;
      pos[o + 2] = fr.z + xy[0] * fr.wz + xy[1] * fr.hz;
      base[o] = fr.x + xyb[0] * fr.wx + xyb[1] * fr.hx;
      base[o + 1] = fr.y + xyb[0] * fr.wy + xyb[1] * fr.hy;
      base[o + 2] = fr.z + xyb[0] * fr.wz + xyb[1] * fr.hz;
      if (i === 0) {
        sec0[j * 2] = xyb[0];
        sec0[j * 2 + 1] = xyb[1];
      } else if (i === Ns) {
        sec1[j * 2] = xyb[0];
        sec1[j * 2 + 1] = xyb[1];
      }
    }
  }

  const colliders = buildColliders(p, spine, sec);
  const placement = computePlacement(spine);
  applyPlacement(pos, placement);
  applyPlacement(base, placement);
  placeColliders(colliders, placement);

  const cap0 = coons(pos, 0, nW, nE, 3);
  const cap1 = coons(pos, Ns * M * 3, nW, nE, 3);
  if (brk > 0) {
    // Grain de rupture : l'intérieur des faces de cassure est grenu, pas lisse.
    roughenCap(cap0, capRing(pos, 0, M), nW, nE, breakNoise, 0.3 * p.endBreak * p.thickness, hwRes, 0);
    roughenCap(cap1, capRing(pos, Ns * M * 3, M), nW, nE, breakNoise, 0.3 * p.endBreak * p.thickness, hwRes, 61.3);
  }
  const capSec0 = coons(sec0, 0, nW, nE, 2);
  const capSec1 = coons(sec1, 0, nW, nE, 2);

  const temper = tLevel ? { chart: p.temperChart, level: tLevel } : null;
  const partial = { rings, nW, nE, M, pos, base, cap0, cap1, capSec0, capSec1, temper };
  const vol = signedVolume(partial);

  return {
    ...partial,
    flip: vol < 0,
    colliders,
    info: {
      rings,
      widthSegments: nW,
      thicknessSegments: nE,
      turns: res.turns,
      effectivePitch: d.c * TAU,
      effectiveGrowth: d.growth,
      effectiveRadius: d.R0,
      microAttenuation: sec.microAttenuation(),
      selfContacts: relax ? { initial: relax.initial, residual: relax.residual } : null,
    },
  };
}

function buildColliders(p: ChipParams, sp: Spine, sec: SectionEval): Float32Array {
  const d = deriveShape(p);
  const L = p.length;
  const segLen = Math.max(p.width * 1.2, 0.8 * d.Rmin, L / 64, 0.05);
  const nb = Math.max(1, Math.min(64, Math.ceil(L / segLen)));
  const out = new Float32Array(nb * 10);
  const fa = newFrame();
  const fb = newFrame();
  const fm = newFrame();
  const l = newLongi();
  for (let k = 0; k < nb; k++) {
    const sa = (k / nb) * L;
    const sb = ((k + 1) / nb) * L;
    sampleSpine(sp, sa, fa);
    sampleSpine(sp, sb, fb);
    sampleSpine(sp, (sa + sb) / 2, fm);
    sec.longi((sa + sb) / 2, false, l);
    const len = len3(fb.x - fa.x, fb.y - fa.y, fb.z - fa.z);
    const o = k * 10;
    out[o] = (fa.x + fb.x) / 2;
    out[o + 1] = (fa.y + fb.y) / 2;
    out[o + 2] = (fa.z + fb.z) / 2;
    // Axes : T, W, T × W
    let tx = fb.x - fa.x;
    let ty = fb.y - fa.y;
    let tz = fb.z - fa.z;
    const tl = len3(tx, ty, tz) || 1;
    tx /= tl;
    ty /= tl;
    tz /= tl;
    let wx = fm.wx;
    let wy = fm.wy;
    let wz = fm.wz;
    const dot = wx * tx + wy * ty + wz * tz;
    wx -= dot * tx;
    wy -= dot * ty;
    wz -= dot * tz;
    const wl = len3(wx, wy, wz) || 1;
    wx /= wl;
    wy /= wl;
    wz /= wl;
    const zx = ty * wz - tz * wy;
    const zy = tz * wx - tx * wz;
    const zz = tx * wy - ty * wx;
    const q = quatFromBasis(tx, ty, tz, wx, wy, wz, zx, zy, zz);
    out[o + 3] = q[0];
    out[o + 4] = q[1];
    out[o + 5] = q[2];
    out[o + 6] = q[3];
    out[o + 7] = len / 2 + 0.25 * l.tBase;
    out[o + 8] = l.halfW;
    out[o + 9] = l.tBase / 2 + Math.abs(p.camber) * 0.5;
  }
  return out;
}

function placeColliders(col: Float32Array, pl: { c: number[]; R: number[] }): void {
  const R = pl.R;
  const qr = quatFromBasis(R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]);
  for (let o = 0; o < col.length; o += 10) {
    const x = col[o] - pl.c[0];
    const y = col[o + 1] - pl.c[1];
    const z = col[o + 2] - pl.c[2];
    col[o] = R[0] * x + R[1] * y + R[2] * z;
    col[o + 1] = R[3] * x + R[4] * y + R[5] * z;
    col[o + 2] = R[6] * x + R[7] * y + R[8] * z;
    const q = quatMul(qr, [col[o + 3], col[o + 4], col[o + 5], col[o + 6]]);
    col[o + 3] = q[0];
    col[o + 4] = q[1];
    col[o + 5] = q[2];
    col[o + 6] = q[3];
  }
}

/** Quaternion (x, y, z, w) d'une matrice de rotation donnée par ses colonnes. */
export function quatFromBasis(
  m00: number, m10: number, m20: number,
  m01: number, m11: number, m21: number,
  m02: number, m12: number, m22: number,
): [number, number, number, number] {
  const tr = m00 + m11 + m22;
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = 0.5 / Math.sqrt(tr + 1);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  const n = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
  return [x / n, y / n, z / n, w / n];
}

export function quatMul(a: number[], b: number[]): [number, number, number, number] {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
