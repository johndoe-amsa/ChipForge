import type { ChipMesh } from '../core/geometry/mesh';
import type { RigidTransform } from '../core/export/transform';
import { Rng, hashSeed } from '../core/rng';
import { binBoxes, type BinGeometry } from '../core/bin';
import { quatFromBasis } from '../core/geometry/chip';
import { pyramidGeometry, pyramidPoint, type PyramidGeometry } from '../core/pyramid';

/**
 * Chute physique d'un lot de copeaux sur un plan, dans un bac ou moulé en pyramide (Rapier, WebAssembly chargé à la demande).
 * Chaque copeau est un corps rigide composé de boîtes minces le long de sa fibre.
 * Pas de temps fixe et nombre de pas indépendant de l'affichage : même seed → même tas.
 */

/** Ce que la physique utilise d'un copeau. */
export type PileChip = Pick<ChipMesh, 'bounds' | 'colliders'>;

/**
 * Précision de la simulation :
 * - rapide : pavés de collision regroupés pour les grands lots, tas jugé immobile quand 98 % des
 *   copeaux le sont (et qu'aucun n'est en chute), pyramide démoulée vite (fort amortissement),
 *   détection continue des collisions seulement s'il y a des parois minces à ne pas traverser ;
 * - precise : pavés d'origine quel que soit le lot, plus d'itérations du solveur, attente de
 *   l'immobilité de tous les copeaux, tassement plus long et non amorti de la pyramide.
 */
export type SimPrecision = 'rapide' | 'precise';

interface SimProfile {
  group: (n: number) => number;
  iterations: number;
  /** Détection continue des collisions même sans parois. */
  ccd: boolean;
  /** Part des copeaux qui peuvent encore bouger dans un tas jugé immobile. */
  settleFraction: number;
  heapSteps: number;
  fillSteps: number;
  moldSteps: number;
  freeSteps: number;
  /** Amortissements (linéaire, angulaire) après le retournement de la pyramide. */
  moldDamping: [number, number];
}

const SIM_PROFILES: Record<SimPrecision, SimProfile> = {
  rapide: { group: colliderGroup, iterations: 4, ccd: false, settleFraction: 0.02, heapSteps: 1500, fillSteps: 1500, moldSteps: 300, freeSteps: 300, moldDamping: [2, 4] },
  precise: { group: () => 1, iterations: 8, ccd: true, settleFraction: 0, heapSteps: 2400, fillSteps: 2200, moldSteps: 600, freeSteps: 600, moldDamping: [0.15, 1.4] },
};

export interface PileOptions {
  seed: number;
  /** Rayon de la zone de chute (mm) ; 0 = automatique. Ignoré avec un bac. */
  spread: number;
  /** Bac à copeaux (parois fixes), ou null pour une chute sur la grille. */
  bin?: BinGeometry | null;
  /** Tas en pyramide : pente des faces (degrés), ou null. Ignoré avec un bac. */
  pyramid?: number | null;
  /** Précision de la simulation (défaut : rapide). */
  precision?: SimPrecision;
  /** Appelé régulièrement pendant la chute ; `read` donne les positions du moment. */
  onFrame?: (read: () => RigidTransform[], progress: number) => void;
  /** Bilan de fin de simulation (tests, diagnostic). */
  onEnd?: (info: PileEnd) => void;
  signal?: { cancelled: boolean };
}

export interface PileEnd {
  steps: number;
  reason: 'immobile' | 'limite' | 'annule';
  /** Copeaux encore en mouvement, et en chute (vitesse verticale nettement négative). */
  moving: number;
  falling: number;
  /** Copeaux qui ne touchent rien (ni la grille, ni le bac, ni un autre copeau) : restés en l'air. */
  airborne: number;
}

type RapierModule = typeof import('@dimforge/rapier3d-simd-compat');
let rapierPromise: Promise<RapierModule> | null = null;

async function loadRapier(): Promise<RapierModule> {
  rapierPromise ??= import('@dimforge/rapier3d-simd-compat').then(async (m) => {
    const R = (m as unknown as { default?: RapierModule }).default ?? m;
    await R.init();
    return R;
  });
  return rapierPromise;
}

export function chipRadius(m: PileChip): number {
  const b = m.bounds;
  let r = 0;
  for (const x of [b[0], b[3]]) for (const y of [b[1], b[4]]) for (const z of [b[2], b[5]]) r = Math.max(r, Math.hypot(x, y, z));
  return Math.max(r, 1e-3);
}

/** Volume de la boîte englobante d'un copeau (mm³). */
export function boxVolume(m: PileChip): number {
  const b = m.bounds;
  return Math.max(0, b[3] - b[0]) * Math.max(0, b[4] - b[1]) * Math.max(0, b[5] - b[2]);
}

/** Pyramide d'un tas moulé en pyramide (pente en degrés), dimensionnée selon le volume des copeaux. */
export function pilePyramid(meshes: PileChip[], slope: number): PyramidGeometry {
  return pyramidGeometry(meshes.map(boxVolume), slope);
}

/**
 * Point de chute dans le disque de rayon R (les copeaux forment un monticule) ; avec un bac,
 * ramené à l'intérieur du fond (marge r aux parois). La suite aléatoire ne dépend pas du
 * réceptacle.
 */
function dropPoint(rng: Rng, R: number, bin: BinGeometry | null | undefined, r: number): [number, number] {
  const a = rng.next() * Math.PI * 2;
  const d = Math.sqrt(rng.next()) * R;
  let x = Math.cos(a) * d;
  let z = Math.sin(a) * d;
  if (bin) {
    const ax = Math.max(0, bin.length / 2 - r);
    const az = Math.max(0, bin.width / 2 - r);
    x = Math.max(-ax, Math.min(ax, x));
    z = Math.max(-az, Math.min(az, z));
  }
  return [x, z];
}

/** Dispersion sans physique : copeaux posés à plat, orientations aléatoires autour de Y. */
export function scatterPile(meshes: PileChip[], seed: number, spread: number, bin?: BinGeometry | null, pyramid?: number | null): RigidTransform[] {
  const rng = new Rng(hashSeed(seed, 'scatter'));
  const radii = meshes.map(chipRadius);
  if (pyramid && !bin) {
    // Copeaux tirés au hasard dans le volume de la pyramide.
    const g = pilePyramid(meshes, pyramid);
    return meshes.map(() => ({ t: pyramidPoint(rng, g), q: rng.quaternion() }));
  }
  const mean = radii.reduce((a, b) => a + b, 0) / Math.max(1, radii.length);
  const R = spread > 0 ? spread : mean * Math.sqrt(meshes.length) * 1.1;
  return meshes.map((m, i) => {
    const [x, z] = dropPoint(rng, R, bin, radii[i]);
    const ang = rng.next() * Math.PI * 2;
    const q: [number, number, number, number] = [0, Math.sin(ang / 2), 0, Math.cos(ang / 2)];
    return { q, t: [x, -m.bounds[1], z] };
  });
}

export async function simulatePile(meshes: PileChip[], opt: PileOptions): Promise<RigidTransform[]> {
  const R = await loadRapier();
  const rng = new Rng(hashSeed(opt.seed, 'pile'));
  const n = meshes.length;
  const radii = meshes.map(chipRadius);
  const sorted = [...radii].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1;
  // Normalisation : un copeau médian mesure ~1 unité (zone de confort du solveur).
  const k = 0.5 / median;
  const minHalf = 0.012;
  const prof = SIM_PROFILES[opt.precision ?? 'rapide'];

  const world = new R.World({ x: 0, y: -9.81, z: 0 });
  world.integrationParameters.dt = 1 / 120;
  world.integrationParameters.numSolverIterations = prof.iterations;

  // Sol épais : même tombé de très haut, un copeau ne peut pas le traverser en un pas.
  const ground = world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(0, -5, 0));
  world.createCollider(R.ColliderDesc.cuboid(500, 5, 500).setFriction(0.8), ground);
  if (opt.bin) {
    // Parois du bac (le fond est le sol). Épaisseur portée à 0,1 unité au moins pour la
    // stabilité du solveur, sans déplacer la face intérieure.
    const walls = world.createRigidBody(R.RigidBodyDesc.fixed());
    for (const box of binBoxes(opt.bin).slice(1)) {
      const half = box.half.map((h) => h * k) as [number, number, number];
      const c = box.center.map((v) => v * k) as [number, number, number];
      for (const a of [0, 2]) {
        if (box.half[a] !== opt.bin.wall / 2) continue;
        const grow = Math.max(0, 0.05 - half[a]);
        half[a] += grow;
        c[a] += Math.sign(c[a]) * grow;
      }
      world.createCollider(R.ColliderDesc.cuboid(...half).setTranslation(...c).setFriction(0.6), walls);
    }
  }

  // Placement initial sans recouvrement : empilement en colonne dans un disque.
  const meanR = radii.reduce((a, b) => a + b, 0) / Math.max(1, n);
  // Zone de chute étroite par défaut : les copeaux s'empilent en monticule.
  const spreadN = opt.spread > 0 ? opt.spread * k : Math.max(0.8, meanR * k * Math.sqrt(n) * 0.38);
  const binN = opt.bin ? { ...opt.bin, length: opt.bin.length * k, width: opt.bin.width * k } : null;
  const column = new DropColumn();
  const ccd = prof.ccd || !!opt.bin || !!opt.pyramid;
  // Grands lots en simulation rapide : pavés de collision regroupés (le coût d'un pas croît avec
  // le nombre de contacts).
  const group = prof.group(n);
  // Tas en pyramide, moulé comme un pâté de sable : les copeaux remplissent d'abord une trémie
  // pyramidale (moule tête en bas), puis le contenu est retourné d'un demi-tour autour de X
  // (rotation, pas symétrie : les copeaux ne changent pas de sens d'enroulement), se tasse contre
  // le moule à l'endroit, et le moule est retiré.
  const pyr = opt.pyramid && !opt.bin ? pilePyramid(meshes, opt.pyramid) : null;
  const tan = pyr ? Math.tan((pyr.slope * Math.PI) / 180) : 1;
  let mold = pyr ? createMold(R, world, 0, tan, 1, 3 * Math.hypot(pyr.half, pyr.height) * k) : null;
  // Colonne de chute au-dessus de la trémie, dans son ouverture (évasée vers le haut).
  const fillY0 = pyr ? 1.1 * pyr.height * k : 0;
  const fillR = pyr ? Math.max(0.3, 0.85 * pyr.half * k) : 0;
  const coarse = new Map<Float32Array, Float32Array>();
  const bodies = meshes.map((m, i) => {
    const r = radii[i] * k;
    const [x, y, z] = column.add(() => dropPoint(rng, pyr ? fillR : spreadN, binN, r), r, (pyr ? fillY0 : 0) + 0.05);
    const [qx, qy, qz, qw] = rng.quaternion();
    const body = world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setRotation({ x: qx, y: qy, z: qz, w: qw })
        .setLinearDamping(0.15)
        .setAngularDamping(1.4)
        .setCcdEnabled(ccd)
        .setAngvel({ x: rng.range(-0.5, 0.5), y: rng.range(-0.5, 0.5), z: rng.range(-0.5, 0.5) }),
    );
    let col = coarse.get(m.colliders);
    if (!col) coarse.set(m.colliders, (col = coarsenColliders(m.colliders, group)));
    for (let o = 0; o < col.length; o += 10) {
      const desc = R.ColliderDesc.cuboid(
        Math.max(col[o + 7] * k, minHalf),
        Math.max(col[o + 8] * k, minHalf),
        Math.max(col[o + 9] * k, minHalf),
      )
        .setTranslation(col[o] * k, col[o + 1] * k, col[o + 2] * k)
        .setRotation({ x: col[o + 3], y: col[o + 4], z: col[o + 5], w: col[o + 6] })
        .setFriction(0.7)
        .setRestitution(0.05)
        .setDensity(1);
      world.createCollider(desc, body);
    }
    return body;
  });

  const read = (): RigidTransform[] =>
    bodies.map((b) => {
      const t = b.translation();
      const q = b.rotation();
      return { q: [q.x, q.y, q.z, q.w], t: [t.x / k, t.y / k, t.z / k] };
    });

  // Pyramide : remplissage de la trémie, retournement et tassement dans le moule, démoulage.
  let phase: 'tremie' | 'moule' | 'libre' = pyr ? 'tremie' : 'libre';
  const { fillSteps, moldSteps, freeSteps } = prof;
  let phaseEnd = pyr ? fillSteps : prof.heapSteps;
  const maxSteps = pyr ? fillSteps + moldSteps + freeSteps : prof.heapSteps;
  const flip = () => {
    // Le point le plus haut du remplissage devient la base, posée sur la grille.
    let top = 0;
    bodies.forEach((b, i) => (top = Math.max(top, b.translation().y + radii[i] * k)));
    for (const b of bodies) {
      const t = b.translation();
      const q = b.rotation();
      b.setTranslation({ x: t.x, y: top - t.y, z: -t.z }, false);
      b.setRotation({ x: q.w, y: -q.z, z: q.y, w: -q.x }, false);
      b.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.setAngvel({ x: 0, y: 0, z: 0 }, false);
      // Simulation rapide : le tas moulé n'a plus qu'à se tasser, amortissement fort.
      b.setLinearDamping(prof.moldDamping[0]);
      b.setAngularDamping(prof.moldDamping[1]);
      b.wakeUp();
    }
    world.removeRigidBody(mold!);
    mold = createMold(R, world, top, tan, -1, 1.15 * Math.hypot(top, top / tan));
  };
  // Copeau « en chute » : il descend encore nettement (unités : ~ un copeau médian par seconde).
  const FALL_SPEED = 0.3;
  const census = () => {
    let moving = 0;
    let falling = 0;
    for (const b of bodies) {
      if (b.isSleeping()) continue;
      const v = b.linvel();
      const w = b.angvel();
      if (Math.hypot(v.x, v.y, v.z) > 0.01 || Math.hypot(w.x, w.y, w.z) > 0.05) moving++;
      if (v.y < -FALL_SPEED) falling++;
    }
    return { moving, falling };
  };
  // Les durées des phases sont des prévisions : tant que des copeaux tombent encore (grand lot,
  // colonne de chute haute), la phase est prolongée, jusqu'à 3 fois la durée prévue au total.
  const EXTEND = 240;
  const stepCap = 3 * maxSteps;
  let planned = maxSteps;
  let step = 0;
  let reason: PileEnd['reason'] = 'limite';
  let nextCheck = 180;
  const turn = new MessageChannel();
  try {
    while (step < stepCap) {
      // Calcul par tranches, pour montrer la chute et pouvoir l'interrompre. Le résultat ne dépend
      // que du nombre total de pas, pas de la durée des tranches (déterministe).
      const t0 = performance.now();
      do {
        world.step();
        step++;
      } while (step < nextCheck && step < phaseEnd && step < stepCap && performance.now() - t0 < SLICE_MS);
      if (opt.signal?.cancelled) break;
      let settled = false;
      if (step >= nextCheck || step >= phaseEnd) {
        const c = census();
        if (step >= nextCheck) {
          nextCheck += 60;
          // Tas immobile : aucun copeau en chute, et au plus quelques-uns qui bougent encore (un
          // copeau qui tremble ne doit pas retenir tout le lot).
          settled = c.falling === 0 && c.moving <= prof.settleFraction * n;
        }
        // Fin de phase prévue alors que des copeaux tombent encore : on prolonge.
        if (!settled && step >= phaseEnd && c.falling > 0 && step + EXTEND <= stepCap) {
          phaseEnd = step + EXTEND;
          planned += EXTEND;
        }
      }
      if (phase !== 'libre' && (settled || step >= phaseEnd)) {
        if (phase === 'tremie') {
          flip();
          phase = 'moule';
          phaseEnd = step + moldSteps;
        } else {
          // Démoulage : le tas tient seul, ses bords se tassent.
          world.removeRigidBody(mold!);
          for (const b of bodies) b.wakeUp();
          phase = 'libre';
          phaseEnd = step + freeSteps;
        }
        nextCheck = step + 120;
      } else if (settled || step >= phaseEnd) {
        reason = settled ? 'immobile' : 'limite';
        break;
      }
      opt.onFrame?.(read, Math.min(0.99, step / planned));
      // Laisse passer les messages en attente (interruption), sans le délai minimal d'un setTimeout.
      await new Promise<void>((r) => {
        turn.port1.onmessage = () => r();
        turn.port2.postMessage(0);
      });
    }
    if (opt.signal?.cancelled) reason = 'annule';
    if (opt.onEnd) {
      const { moving, falling } = census();
      let airborne = 0;
      for (const b of bodies) {
        let touching = false;
        for (let c = 0; c < b.numColliders() && !touching; c++) {
          const col = b.collider(c);
          world.contactPairsWith(col, (other) => {
            if (touching || other.parent()?.handle === b.handle) return;
            world.contactPair(col, other, (m) => {
              if (m.numContacts() > 0) touching = true;
            });
          });
        }
        if (!touching) airborne++;
      }
      opt.onEnd({ steps: step, reason, moving, falling, airborne });
    }
    return read();
  } finally {
    turn.port1.close();
    world.free();
  }
}

/** Durée d'une tranche de calcul entre deux images (ms). */
const SLICE_MS = 30;

/**
 * Colonne de chute : copeaux (sphères englobantes) empilés sans recouvrement. Chacun prend la plus
 * basse de quelques places tirées au hasard : la colonne est bien plus courte, donc la chute aussi.
 */
class DropColumn {
  private readonly placed: { x: number; y: number; z: number; r: number }[] = [];

  add(draw: () => [number, number], r: number, floor: number): [number, number, number] {
    let best: [number, number, number] = [0, Infinity, 0];
    for (let i = 0; i < 8; i++) {
      const [x, z] = draw();
      let y = floor + r;
      for (const p of this.placed) {
        const reach = p.r + r + 0.02;
        const d2 = (p.x - x) ** 2 + (p.z - z) ** 2;
        if (d2 < reach * reach) y = Math.max(y, p.y + Math.sqrt(reach * reach - d2));
      }
      if (y < best[1]) best = [x, y, z];
    }
    this.placed.push({ x: best[0], y: best[1], z: best[2], r });
    return best;
  }
}

/**
 * Moule pyramidal (unités normalisées) : 4 plaques fixes, sommet en (0, apexY, 0), faces de pente
 * tan, partant du sommet vers le haut (dir = 1 : trémie, tête en bas) ou vers le bas (dir = −1 :
 * pyramide à l'endroit) sur une longueur L, posées contre les faces côté extérieur.
 */
function createMold(R: RapierModule, world: InstanceType<RapierModule['World']>, apexY: number, tan: number, dir: 1 | -1, L: number) {
  const body = world.createRigidBody(R.RigidBodyDesc.fixed());
  const cos = 1 / Math.hypot(1, tan);
  const sin = tan * cos;
  const t = 0.1;
  // Face +X : direction (cos, dir·sin) depuis le sommet, normale sortante (sin, −dir·cos).
  const alpha = Math.atan2(-dir * cos, sin);
  const sz = Math.sin(alpha / 2);
  const cz = Math.cos(alpha / 2);
  const cx = (L / 2) * cos + sin * t;
  const cy = apexY + dir * (L / 2) * sin - dir * cos * t;
  const depth = L * cos + 4 * t;
  for (let f = 0; f < 4; f++) {
    const beta = (f * Math.PI) / 2;
    const sy = Math.sin(beta / 2);
    const cyq = Math.cos(beta / 2);
    world.createCollider(
      R.ColliderDesc.cuboid(t, L / 2, depth)
        .setTranslation(cx * Math.cos(beta), cy, -cx * Math.sin(beta))
        .setRotation({ x: sy * sz, y: cz * sy, z: cyq * sz, w: cyq * cz })
        .setFriction(0.3),
      body,
    );
  }
  return body;
}

function rotate(q: ArrayLike<number>, o: number, x: number, y: number, z: number): [number, number, number] {
  const qx = q[o], qy = q[o + 1], qz = q[o + 2], qw = q[o + 3];
  // v + 2w(u × v) + 2u × (u × v)
  const cx = qy * z - qz * y;
  const cy = qz * x - qx * z;
  const cz = qx * y - qy * x;
  return [x + 2 * (qw * cx + qy * cz - qz * cy), y + 2 * (qw * cy + qz * cx - qx * cz), z + 2 * (qw * cz + qx * cy - qy * cx)];
}

/** Nombre de pavés de collision regroupés selon la taille du lot. */
export function colliderGroup(n: number): number {
  return n <= 120 ? 1 : n <= 400 ? 2 : 3;
}

/**
 * Regroupe les pavés de collision d'un copeau par paquets de g pavés consécutifs le long de la
 * fibre : chaque paquet devient un pavé orienté (axe le long de la corde du paquet) qui contient
 * tous les sommets des pavés d'origine. Moins de pavés = simulation bien plus rapide pour les
 * grands tas, au prix d'une enveloppe un peu plus large.
 */
export function coarsenColliders(col: Float32Array, g: number): Float32Array {
  const nb = col.length / 10;
  if (g <= 1 || nb <= 1) return col;
  const groups = Math.ceil(nb / g);
  const out = new Float32Array(groups * 10);
  for (let gi = 0; gi < groups; gi++) {
    const a = gi * g;
    const b = Math.min(nb, a + g) - 1;
    // Axe T : corde du paquet (ou axe du pavé s'il est seul) ; W : moyenne des W, orthogonalisée.
    let tx = col[b * 10] - col[a * 10];
    let ty = col[b * 10 + 1] - col[a * 10 + 1];
    let tz = col[b * 10 + 2] - col[a * 10 + 2];
    if (Math.hypot(tx, ty, tz) < 1e-9) [tx, ty, tz] = rotate(col, a * 10 + 3, 1, 0, 0);
    let tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl;
    ty /= tl;
    tz /= tl;
    let wx = 0, wy = 0, wz = 0;
    for (let i = a; i <= b; i++) {
      const w = rotate(col, i * 10 + 3, 0, 1, 0);
      const sgn = i > a && w[0] * wx + w[1] * wy + w[2] * wz < 0 ? -1 : 1;
      wx += sgn * w[0];
      wy += sgn * w[1];
      wz += sgn * w[2];
    }
    const d = wx * tx + wy * ty + wz * tz;
    wx -= d * tx;
    wy -= d * ty;
    wz -= d * tz;
    let wl = Math.hypot(wx, wy, wz);
    if (wl < 1e-9) {
      // W parallèle à T : n'importe quelle perpendiculaire.
      [wx, wy, wz] = Math.abs(tx) < 0.9 ? [0, -tz, ty] : [tz, 0, -tx];
      wl = Math.hypot(wx, wy, wz);
    }
    wx /= wl;
    wy /= wl;
    wz /= wl;
    const zx = ty * wz - tz * wy;
    const zy = tz * wx - tx * wz;
    const zz = tx * wy - ty * wx;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = a; i <= b; i++) {
      const o = i * 10;
      for (let c = 0; c < 8; c++) {
        const v = rotate(col, o + 3, c & 1 ? col[o + 7] : -col[o + 7], c & 2 ? col[o + 8] : -col[o + 8], c & 4 ? col[o + 9] : -col[o + 9]);
        const px = col[o] + v[0], py = col[o + 1] + v[1], pz = col[o + 2] + v[2];
        const pr = [px * tx + py * ty + pz * tz, px * wx + py * wy + pz * wz, px * zx + py * zy + pz * zz];
        for (let e = 0; e < 3; e++) {
          lo[e] = Math.min(lo[e], pr[e]);
          hi[e] = Math.max(hi[e], pr[e]);
        }
      }
    }
    const m = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
    const o = gi * 10;
    out[o] = m[0] * tx + m[1] * wx + m[2] * zx;
    out[o + 1] = m[0] * ty + m[1] * wy + m[2] * zy;
    out[o + 2] = m[0] * tz + m[1] * wz + m[2] * zz;
    out.set(quatFromBasis(tx, ty, tz, wx, wy, wz, zx, zy, zz), o + 3);
    out[o + 7] = (hi[0] - lo[0]) / 2;
    out[o + 8] = (hi[1] - lo[1]) / 2;
    out[o + 9] = (hi[2] - lo[2]) / 2;
  }
  return out;
}
