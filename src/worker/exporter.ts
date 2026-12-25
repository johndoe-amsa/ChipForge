import { gridSize } from '../core/geometry/chip';
import { meshCounts } from '../core/geometry/mesh';
import { sanitizeParams } from '../core/params';
import { binBoxes, type BinGeometry } from '../core/bin';
import { GlbWriter } from '../core/export/glb';
import { ObjWriter, writeMTL, type ObjOffsets, type TemperMaterial } from '../core/export/obj';
import { safeFileName } from '../core/export/transform';
import { TEXTURE_KINDS, textureFile, textureSpec } from '../core/export/textures';
import { BlockDeflater, deflateBlock, zipParts, type ZipBlock, type ZipEntry } from '../core/export/zip';
import { findMaterial } from '../core/presets/presets';
import type { Copy, ExportedFile, ExportRequest, ExportStats, Task, TaskOutput, TaskType } from './protocol';

/**
 * Export d'une scène : les calculs sont découpés en tâches indépendantes (un modèle, une part
 * d'OBJ, une texture), confiées à `run` et menées de front ; il ne reste ici que l'assemblage.
 */

export type RunTask = <K extends TaskType>(task: Task<K>) => Promise<TaskOutput<K>>;

/** Sommets par part d'OBJ : assez pour amortir le calcul du modèle, assez peu pour répartir un grand tas. */
const OBJ_PART = 700_000;

/** Dimensions de bac reçues : nombres finis et bornés, sinon pas de bac. */
function cleanBin(b: BinGeometry | null | undefined): BinGeometry | null {
  if (!b) return null;
  const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 10000;
  return ok(b.length) && ok(b.width) && ok(b.height) && ok(b.wall) ? { length: b.length, width: b.width, height: b.height, wall: b.wall } : null;
}

const total = (parts: Uint8Array[]) => parts.reduce((a, p) => a + p.length, 0);

export async function exportScene(
  req: ExportRequest,
  run: RunTask,
  progress: (done: number, total: number) => void = () => {},
): Promise<{ file: ExportedFile; stats: ExportStats }> {
  const { options, quality } = req;
  const base = safeFileName(options.baseName);
  const bin = cleanBin(options.bin);

  // Copies de chaque modèle : le modèle est calculé une fois pour toutes ses copies.
  const copies: Copy[][] = req.chips.map(() => []);
  req.placements.forEach((p, i) => copies[p.model].push({ name: safeFileName(p.name, `copeau_${i + 1}`), transform: p.transform }));
  const models = req.chips.map((spec, k) => ({ spec, copies: copies[k] })).filter((m) => m.copies.length);
  const stats: ExportStats = { chips: req.placements.length, models: models.length, quads: 0, vertices: 0 };

  let done = 0;
  let planned = 0;
  const track = <T>(p: Promise<T>): Promise<T> => {
    planned++;
    return p.then((v) => {
      progress(++done, planned);
      return v;
    });
  };

  if (req.format === 'step') {
    const out = await track(run<'step'>({ type: 'step', models, quality, bin, fileName: `${base}.stp` }));
    stats.quads = out.quads;
    stats.vertices = out.vertices;
    return { file: { name: `${base}.stp`, mime: 'application/step', parts: out.parts, size: total(out.parts) }, stats };
  }

  const { finish } = findMaterial(options.material);
  const textured = options.textures && options.uvMode === 'reel' && models.length > 0;
  const spec = textured ? textureSpec(sanitizeParams(models[0].spec.params), finish, options.uvScaleMM) : null;
  const textures = (format: 'exr' | 'png') =>
    Promise.all(spec ? TEXTURE_KINDS.map(async (kind) => ({ kind, ...(await track(run<'texture'>({ type: 'texture', kind, spec, format }))) })) : []);
  const { unit, uvMode, uvScaleMM } = options;

  if (req.format === 'glb') {
    const [maps, encoded] = await Promise.all([
      textures('png'),
      Promise.all(models.map((m, k) => track(run<'glb'>({ type: 'glb', spec: m.spec, quality, options: { unit, uvMode, uvScaleMM }, shift: textured ? k : 0 })))),
    ]);
    const writer = new GlbWriter({ unit, uvMode, uvScaleMM, rootName: base, finish });
    for (const { kind, relief, roughness } of maps) writer.addTextures(kind, relief.data[0], roughness.data[0]);
    encoded.forEach((e, k) => {
      stats.quads += e.quads;
      stats.vertices += e.vertices;
      writer.addEncoded(models.length > 1 ? `modele_${String(k + 1).padStart(3, '0')}` : 'copeau', e.primitives, models[k].copies);
    });
    if (bin) writer.addBoxes('bac', binBoxes(bin));
    const parts = writer.finish();
    return { file: { name: `${base}.glb`, mime: 'model/gltf-binary', parts, size: total(parts) }, stats };
  }

  // OBJ : la taille de chaque maillage est connue d'avance, donc aussi les numéros de sommets de
  // chaque part ; les parts s'écrivent et se compressent en parallèle.
  const mtlName = `${base}.mtl`;
  const objOptions = { unit, uvMode, uvScaleMM, mtlName, uvShift: textured };
  const at: ObjOffsets = { positions: 0, uvs: 0, normals: 0, chips: 0 };
  const jobs: Promise<TaskOutput<'obj'>>[] = [];
  const maps = textures('exr');
  for (const m of models) {
    const n = meshCounts(gridSize(sanitizeParams(m.spec.params), m.spec.seed >>> 0, quality));
    const each = Math.max(1, Math.floor(OBJ_PART / n.positions));
    for (let i = 0; i < m.copies.length; i += each) {
      const part = m.copies.slice(i, i + each);
      jobs.push(track(run<'obj'>({ type: 'obj', spec: m.spec, quality, options: objOptions, copies: part, from: { ...at } })));
      at.positions += n.positions * part.length;
      at.uvs += n.uvs * part.length;
      at.normals += n.normals * part.length;
      at.chips += part.length;
    }
    stats.quads += n.quads * m.copies.length;
  }
  stats.vertices = at.positions;
  const [images, parts] = await Promise.all([maps, Promise.all(jobs)]);

  const own = (write: (w: ObjWriter) => void, from?: ObjOffsets): ZipBlock => {
    const out = new BlockDeflater();
    const w = new ObjWriter(objOptions, (chunk) => out.push(chunk), from);
    write(w);
    w.finish();
    return out.finish();
  };
  const blocks = [own(() => {}), ...parts.map((p) => p.block)];
  if (bin) blocks.push(own((w) => w.addBoxes('bac', binBoxes(bin)), at));
  const temper = new Map<string, TemperMaterial>();
  for (const p of parts) for (const t of p.temper) if (!temper.has(t.name)) temper.set(t.name, t);
  const textureDir = textured ? `${base}_textures` : null;
  const entries: ZipEntry[] = [
    { name: `${base}.obj`, blocks },
    { name: mtlName, blocks: [deflateBlock(new TextEncoder().encode(writeMTL(temper.values(), !!bin, { finish, textureDir })))] },
  ];
  // Images déjà compressées : rangées telles quelles dans l'archive.
  for (const { kind, relief, roughness } of images) {
    entries.push({ name: `${textureDir}/${textureFile(kind, 'relief')}`, stored: true, blocks: [relief] });
    entries.push({ name: `${textureDir}/${textureFile(kind, 'rugosite')}`, stored: true, blocks: [roughness] });
  }
  const zip = zipParts(entries);
  return { file: { name: `${base}.zip`, mime: 'application/zip', parts: zip, size: total(zip) }, stats };
}
