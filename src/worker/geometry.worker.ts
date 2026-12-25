/// <reference lib="webworker" />
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from 'fflate';
import { buildChipGrid } from '../core/geometry/chip';
import { gridToMesh, type ChipMesh } from '../core/geometry/mesh';
import { ObjWriter, writeMTL } from '../core/export/obj';
import { writeSTEPStream, type StepItem } from '../core/export/step';
import { GlbWriter } from '../core/export/glb';
import { IDENTITY, safeFileName, type RigidTransform } from '../core/export/transform';
import { TEXTURE_KINDS, encodeTexture, encodeTexturePNG, textureFile, textureMaps, textureSpec } from '../core/export/textures';
import { findMaterial } from '../core/presets/presets';
import { sanitizeParams } from '../core/params';
import { meshTransferables, type ChipSpec, type ExportedFile, type WorkerRequest, type WorkerResponse } from './protocol';
import { binBoxes, type BinGeometry } from '../core/bin';

/** Dimensions de bac reçues : nombres finis et bornés, sinon pas de bac. */
function cleanBin(b: BinGeometry | null | undefined): BinGeometry | null {
  if (!b) return null;
  const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 10000;
  return ok(b.length) && ok(b.width) && ok(b.height) && ok(b.wall) ? { length: b.length, width: b.width, height: b.height, wall: b.wall } : null;
}

/**
 * Worker de génération : maillages d'aperçu et fichiers d'export, hors du thread d'interface.
 * Une nouvelle requête de génération annule la précédente (vérifiée entre deux copeaux).
 */

const ctx = self as unknown as DedicatedWorkerGlobalScope;
let latestGenerate = 0;

const post = (msg: WorkerResponse, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);
const yieldToEvents = () => new Promise<void>((r) => setTimeout(r, 0));

ctx.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (!req || typeof req !== 'object') return;
  if (req.type === 'generate') {
    latestGenerate = req.id;
    void generate(req).catch((e) => post({ type: 'error', id: req.id, message: String(e?.message ?? e) }));
  } else if (req.type === 'export') {
    void exportFile(req).catch((e) => post({ type: 'error', id: req.id, message: String(e?.message ?? e) }));
  }
};

async function generate(req: Extract<WorkerRequest, { type: 'generate' }>): Promise<void> {
  const t0 = performance.now();
  const meshes: ChipMesh[] = [];
  for (let i = 0; i < req.chips.length; i++) {
    if (i > 0) {
      await yieldToEvents();
      if (req.id !== latestGenerate) {
        post({ type: 'cancelled', id: req.id });
        return;
      }
      post({ type: 'progress', id: req.id, done: i, total: req.chips.length });
    }
    const c = req.chips[i];
    meshes.push(gridToMesh(buildChipGrid(sanitizeParams(c.params), c.seed >>> 0, req.quality)));
  }
  if (req.id !== latestGenerate) {
    post({ type: 'cancelled', id: req.id });
    return;
  }
  post({ type: 'generated', id: req.id, meshes, ms: performance.now() - t0 }, meshes.flatMap(meshTransferables));
}

async function exportFile(req: Extract<WorkerRequest, { type: 'export' }>): Promise<void> {
  const t0 = performance.now();
  const { options } = req;
  const base = safeFileName(options.baseName);
  const total = req.placements.length;
  const bin = cleanBin(options.bin);
  const parts: Uint8Array[] = [];
  let quads = 0;
  let vertices = 0;
  let rawBytes = 0;
  const progress = (done: number, of: number) => post({ type: 'progress', id: req.id, done, total: of });

  // Copies de chaque modèle : le modèle est calculé une fois, écrit, puis libéré.
  const copies: { name: string; transform: RigidTransform }[][] = req.chips.map(() => []);
  req.placements.forEach((p, i) => copies[p.model].push({ name: safeFileName(p.name, `copeau_${i + 1}`), transform: p.transform }));
  const used = req.chips.map((spec, k) => ({ spec, copies: copies[k] })).filter((m) => m.copies.length);
  const grid = (spec: ChipSpec) => buildChipGrid(sanitizeParams(spec.params), spec.seed >>> 0, req.quality);

  const { finish: look } = findMaterial(options.material);
  const textured = options.textures && options.uvMode === 'reel' && used.length > 0;
  const spec = textured ? textureSpec(sanitizeParams(used[0].spec.params), look, options.uvScaleMM) : null;

  if (req.format === 'glb') {
    const writer = new GlbWriter({ unit: options.unit, uvMode: options.uvMode, uvScaleMM: options.uvScaleMM, rootName: base, finish: look });
    if (spec) {
      for (const kind of TEXTURE_KINDS) {
        const png = encodeTexturePNG(textureMaps(kind, spec), spec.sizeMM);
        writer.addTextures(kind, png.relief, png.roughness);
      }
    }
    for (let k = 0; k < used.length; k++) {
      const mesh = gridToMesh(grid(used[k].spec));
      quads += mesh.quads.length / 4;
      vertices += mesh.positions.length / 3;
      writer.addModel(used.length > 1 ? `modele_${String(k + 1).padStart(3, '0')}` : 'copeau', mesh, used[k].copies);
      progress(k + 1, used.length);
      await yieldToEvents();
    }
    if (bin) writer.addBoxes('bac', binBoxes(bin));
    const blocks = writer.finish();
    rawBytes = blocks.reduce((a, p) => a + p.length, 0);
    finish({ name: `${base}.glb`, mime: 'model/gltf-binary', parts: blocks, size: rawBytes });
    return;
  }

  if (req.format === 'obj') {
    // Archive ZIP produite en flux : chaque copeau est écrit, compressé puis libéré.
    let zipError: Error | null = null;
    const zip = new Zip((err, chunk) => {
      if (err) zipError = err;
      else parts.push(chunk);
    });
    const mtlName = `${base}.mtl`;
    const objEntry = new ZipDeflate(`${base}.obj`, { level: 6 });
    zip.add(objEntry);
    const writer = new ObjWriter({ ...options, mtlName, uvShift: textured }, (chunk) => objEntry.push(chunk, false));
    let done = 0;
    for (const m of used) {
      const mesh = gridToMesh(grid(m.spec));
      for (const c of m.copies) {
        quads += mesh.quads.length / 4;
        vertices += mesh.positions.length / 3;
        writer.add({ name: c.name, mesh, transform: c.transform });
        progress(++done, total);
        await yieldToEvents();
      }
    }
    if (bin) writer.addBoxes('bac', binBoxes(bin));
    writer.finish();
    rawBytes = writer.bytesWritten;
    objEntry.push(new Uint8Array(0), true);
    const mtl = new ZipDeflate(mtlName, { level: 6 });
    zip.add(mtl);
    const textureDir = textured ? `${base}_textures` : null;
    mtl.push(strToU8(writeMTL(writer.temperMaterials.values(), writer.hasBin, { finish: look, textureDir })), true);
    if (spec) {
      for (const kind of TEXTURE_KINDS) {
        const files = encodeTexture(textureMaps(kind, spec), spec.sizeMM);
        for (const [map, data] of [['relief', files.relief], ['rugosite', files.roughness]] as const) {
          // Images déjà compressées : rangées telles quelles dans l'archive.
          const entry = new ZipPassThrough(`${textureDir}/${textureFile(kind, map)}`);
          zip.add(entry);
          entry.push(data, true);
        }
        await yieldToEvents();
      }
    }
    zip.end();
    if (zipError) throw zipError;
    finish({ name: `${base}.zip`, mime: 'application/zip', parts, size: parts.reduce((a, p) => a + p.length, 0) });
    return;
  }

  const getItem = (k: number): StepItem => {
    if (k >= used.length) return { name: 'bac', boxes: binBoxes(bin!) };
    const m = used[k];
    const g = grid(m.spec);
    quads += (g.rings - 1) * g.M;
    vertices += g.rings * g.M;
    progress(k + 1, used.length);
    // Un seul exemplaire : pièce du nom du copeau ; sinon un modèle et ses occurrences.
    const name = m.copies.length > 1 ? `modele_${String(k + 1).padStart(3, '0')}` : m.copies[0].name;
    return { name, grid: g, transform: IDENTITY, instances: m.copies };
  };
  rawBytes = writeSTEPStream(used.length + (bin ? 1 : 0), getItem, `${base}.stp`, (chunk) => parts.push(chunk));
  finish({ name: `${base}.stp`, mime: 'application/step', parts, size: rawBytes });

  function finish(file: ExportedFile): void {
    post(
      {
        type: 'exported',
        id: req.id,
        file,
        stats: { chips: total, models: used.length, quads, vertices, bytes: rawBytes },
        ms: performance.now() - t0,
      },
      // Plusieurs blocs peuvent partager le même tampon : transfert dédoublonné.
      [...new Set(file.parts.map((p) => p.buffer as ArrayBuffer))],
    );
  }
}
