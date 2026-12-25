import { buildChipGrid, type ChipGrid } from '../core/geometry/chip';
import { gridToMesh } from '../core/geometry/mesh';
import { sanitizeParams, type QualitySettings } from '../core/params';
import { binBoxes } from '../core/bin';
import { encodeGlbModel } from '../core/export/glb';
import { ObjWriter } from '../core/export/obj';
import { writeSTEPStream, type StepItem } from '../core/export/step';
import { encodeTexture, encodeTexturePNG, textureMaps } from '../core/export/textures';
import { IDENTITY } from '../core/export/transform';
import { BlockDeflater, storedBlock } from '../core/export/zip';
import type { ChipSpec, Task, TaskMap, TaskOutput, TaskType } from './protocol';

/** Calculs lourds, sans DOM ni état : exécutés par les workers, et directement par les tests. */

const grid = (spec: ChipSpec, quality: QualitySettings): ChipGrid => buildChipGrid(sanitizeParams(spec.params), spec.seed >>> 0, quality);

const HANDLERS: { [K in TaskType]: (task: TaskMap[K]['input']) => TaskMap[K]['output'] } = {
  mesh: ({ spec, quality }) => gridToMesh(grid(spec, quality)),

  texture: ({ kind, spec, format }) => {
    const maps = textureMaps(kind, spec);
    const files = format === 'exr' ? encodeTexture(maps, spec.sizeMM) : encodeTexturePNG(maps, spec.sizeMM);
    return { relief: storedBlock(files.relief), roughness: storedBlock(files.roughness) };
  },

  glb: ({ spec, quality, options, shift }) => {
    const mesh = gridToMesh(grid(spec, quality));
    return { primitives: encodeGlbModel(mesh, options, shift), quads: mesh.quads.length / 4, vertices: mesh.positions.length / 3 };
  },

  obj: ({ spec, quality, options, copies, from }) => {
    const mesh = gridToMesh(grid(spec, quality));
    const out = new BlockDeflater();
    const writer = new ObjWriter(options, (chunk) => out.push(chunk), from);
    for (const { name, transform } of copies) writer.add({ name, mesh, transform });
    writer.finish();
    return { block: out.finish(), temper: [...writer.temperMaterials.values()] };
  },

  step: ({ models, quality, bin, fileName }) => {
    const parts: Uint8Array[] = [];
    let quads = 0;
    let vertices = 0;
    const item = (k: number): StepItem => {
      if (k >= models.length) return { name: 'bac', boxes: binBoxes(bin!) };
      const { spec, copies } = models[k];
      const g = grid(spec, quality);
      quads += (g.rings - 1) * g.M;
      vertices += g.rings * g.M;
      // Un seul exemplaire : pièce du nom du copeau ; sinon un modèle et ses occurrences.
      const name = copies.length > 1 ? `modele_${String(k + 1).padStart(3, '0')}` : copies[0].name;
      return { name, grid: g, transform: IDENTITY, instances: copies };
    };
    writeSTEPStream(models.length + (bin ? 1 : 0), item, fileName, (chunk) => parts.push(chunk));
    return { parts, quads, vertices };
  },
};

export function runTask<K extends TaskType>(task: Task<K>): TaskOutput<K> {
  return (HANDLERS[task.type] as (t: Task<K>) => TaskOutput<K>)(task);
}
