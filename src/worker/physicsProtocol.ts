import type { PileChip, PileOptions } from '../physics/pile';
import type { RigidTransform } from '../core/export/transform';

/** Échanges avec le worker de physique. */

/** Copeaux d'un tas : les modèles une seule fois, puis le modèle de chaque copeau. */
export interface PackedPile {
  models: PileChip[];
  chips: Uint32Array;
}

export type PhysicsRequest =
  | { type: 'simulate'; id: number; pile: PackedPile; options: Omit<PileOptions, 'onFrame' | 'onEnd' | 'signal'> }
  /** L'image précédente est affichée : une nouvelle peut être envoyée. */
  | { type: 'ready'; id: number }
  | { type: 'cancel'; id: number };

export type PhysicsReply =
  | { type: 'frame'; id: number; transforms: Float64Array; progress: number }
  | { type: 'done'; id: number; transforms: Float64Array }
  | { type: 'error'; id: number; message: string };

/** Ne garde que ce dont la physique a besoin : les pavés de collision et la boîte englobante. */
export function packPile(chips: readonly PileChip[]): PackedPile {
  const index = new Map<PileChip, number>();
  const models: PileChip[] = [];
  const ids = Uint32Array.from(chips, (c) => {
    let i = index.get(c);
    if (i === undefined) {
      i = models.length;
      index.set(c, i);
      models.push({ bounds: c.bounds, colliders: c.colliders });
    }
    return i;
  });
  return { models, chips: ids };
}

export function unpackPile({ models, chips }: PackedPile): PileChip[] {
  return Array.from(chips, (i) => models[i]);
}

/** 7 nombres par copeau : rotation (x, y, z, w), puis position. */
export function packTransforms(tr: readonly RigidTransform[]): Float64Array {
  const out = new Float64Array(tr.length * 7);
  tr.forEach(({ q, t }, i) => {
    out.set(q, i * 7);
    out.set(t, i * 7 + 4);
  });
  return out;
}

export function unpackTransforms(a: Float64Array): RigidTransform[] {
  return Array.from({ length: a.length / 7 }, (_, i) => {
    const o = i * 7;
    return { q: [a[o], a[o + 1], a[o + 2], a[o + 3]], t: [a[o + 4], a[o + 5], a[o + 6]] };
  });
}
