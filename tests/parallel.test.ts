import { describe, expect, it } from 'vitest';
import { inflateRawSync } from 'node:zlib';
import { strFromU8, unzipSync } from 'fflate';
import { BlockDeflater, crc32, crc32Combine, deflateBlock, storedBlock, zipParts, type ZipBlock } from '../src/core/export/zip';
import { concatChunks, writeMTL, writeOBJ, type ExportItem } from '../src/core/export/obj';
import { GlbWriter } from '../src/core/export/glb';
import { textureSpec, type SurfaceFinish } from '../src/core/export/textures';
import { buildChipGrid, gridSize } from '../src/core/geometry/chip';
import { gridToMesh, meshCounts } from '../src/core/geometry/mesh';
import { PREVIEW_QUALITY } from '../src/core/params';
import { composePreset, findMaterial, FORMS, PROCESSES } from '../src/core/presets/presets';
import { binBoxes, binGeometry } from '../src/core/bin';
import { meshExportQuality, previewQuality } from '../src/app/quality';
import { exportScene, type RunTask } from '../src/worker/exporter';
import { runTask } from '../src/worker/tasks';
import { Cancelled, poolSize, WorkerPool, type WorkerLike } from '../src/worker/pool';
import { transferables, type ExportRequest, type Task, type TaskReply } from '../src/worker/protocol';
import { packPile, packTransforms, unpackPile, unpackTransforms } from '../src/worker/physicsProtocol';
import { simulatePile, type PileEnd } from '../src/physics/pile';

const bytes = (n: number, seed: number) => {
  let s = seed;
  // Texte répétitif et bruit mêlés : tous les types de blocs DEFLATE.
  return Uint8Array.from({ length: n }, (_, i) => ((s = (s * 48271) % 2147483647) % 7 < 4 ? 48 + (i % 10) : s & 255));
};

describe('archive ZIP par blocs', () => {
  it('CRC de référence, et CRC combiné égal au CRC de l’ensemble', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    for (const [a, b] of [[0, 0], [0, 9], [9, 0], [1, 1], [1000, 77777], [65536, 300001]]) {
      const x = bytes(a, 3);
      const y = bytes(b, 5);
      expect(crc32Combine(crc32(x), crc32(y), b)).toBe(crc32(concatChunks([x, y])));
    }
  });

  it('des blocs compressés à part et mis bout à bout redonnent le fichier', () => {
    const sources = [bytes(5, 1), bytes(0, 2), bytes(200_000, 3), bytes(1, 4), bytes(33_333, 5)];
    const blocks: ZipBlock[] = sources.map((s) => {
      const d = new BlockDeflater();
      for (let i = 0; i < s.length; i += 70_001) d.push(s.subarray(i, i + 70_001));
      return d.finish();
    });
    const picture = bytes(5000, 9);
    const zip = concatChunks(zipParts([{ name: 'été/a.obj', blocks }, { name: 'b.exr', stored: true, blocks: [storedBlock(picture)] }, { name: 'vide.txt', blocks: [deflateBlock(new Uint8Array(0))] }]));
    const files = unzipSync(zip);
    const whole = concatChunks(sources);
    expect(Object.keys(files)).toEqual(['été/a.obj', 'b.exr', 'vide.txt']);
    expect(Buffer.compare(files['été/a.obj'], whole)).toBe(0);
    expect(Buffer.compare(files['b.exr'], picture)).toBe(0);
    expect(files['vide.txt'].length).toBe(0);
    // Second décodeur, indépendant : zlib.
    const raw = concatChunks([...blocks.flatMap((b) => b.data), Uint8Array.of(3, 0)]);
    expect(Buffer.compare(inflateRawSync(raw), whole)).toBe(0);
    const view = new DataView(zip.buffer);
    expect(view.getUint32(14, true)).toBe(crc32(whole));
    expect(view.getUint32(22, true)).toBe(whole.length);
  });

  it('chaque bloc finit sur un octet entier, quelle que soit sa longueur', () => {
    const text = new TextEncoder().encode(Array.from({ length: 400 }, (_, i) => `v ${(Math.sin(i) * 40).toFixed(5)} ${i % 9} ${(i * 0.37).toFixed(4)}\n`).join(''));
    for (let n = 1; n < 700; n++) {
      const part = text.subarray(n, 2 * n + (n % 5) * 1900);
      const raw = concatChunks([...deflateBlock(part).data, ...deflateBlock(text.subarray(0, 40)).data, Uint8Array.of(3, 0)]);
      expect(Buffer.compare(inflateRawSync(raw), concatChunks([part, text.subarray(0, 40)]))).toBe(0);
    }
  });

  it('au-delà de 4 Go, les tailles passent en ZIP64', () => {
    // Le même bloc de 1 Mo répété 5000 fois : 5 Go une fois décompressé.
    const block = deflateBlock(new Uint8Array(1_000_000).fill(65));
    const parts = zipParts([{ name: 'a', blocks: new Array<ZipBlock>(5000).fill(block) }]);
    const head = new DataView(parts[0].buffer);
    expect(head.getUint32(22, true)).toBe(0xffffffff);
    expect(head.getUint16(31, true)).toBe(1);
    expect(Number(head.getBigUint64(35, true))).toBe(5e9);
    expect(Number(head.getBigUint64(43, true))).toBe(parts.slice(1, -2).reduce((a, p) => a + p.length, 0));
  });
});

describe('taille du maillage connue d’avance', () => {
  it('est exacte pour toutes les formes et tous les procédés, évitement compris', () => {
    for (const process of PROCESSES)
      for (const f of FORMS)
        for (const [seed, q] of [[3, PREVIEW_QUALITY], [8, previewQuality('rapide', 1000)]] as const) {
          const p = composePreset({ material: 'acier', process: process.id, form: f.id });
          const m = gridToMesh(buildChipGrid(p, seed, q));
          expect(meshCounts(gridSize(p, seed, q)), `${process.id} ${f.id}`).toEqual({
            positions: m.positions.length / 3,
            uvs: m.vPos.length,
            normals: m.normals.length / 3,
            quads: m.quads.length / 4,
          });
        }
  }, 120_000);
});

describe('export réparti en tâches', () => {
  const material = 'titane';
  const finish: SurfaceFinish = findMaterial(material).finish;
  const quality = { ...meshExportQuality('standard', 100), maxVertices: 4000 };
  const chips = ['6.2', '1.2', '5.2'].map((form, k) => ({
    name: `modele_${k + 1}`,
    params: { ...composePreset({ material, process: 'tournage', form }), temperLevel: 0.2 + 0.3 * k },
    seed: 40 + k,
  }));
  const placements = Array.from({ length: 8 }, (_, i) => ({
    name: `copeau_${i + 1}`,
    model: i % 3,
    transform: { q: [0, Math.sin(i), 0, Math.cos(i)] as [number, number, number, number], t: [9 * i, i, -2 * i] as [number, number, number] },
  }));
  const bin = binGeometry({ length: 60, width: 40, height: 20 }, [4]);
  const request = (format: ExportRequest['format'], textures = false): ExportRequest => ({
    format,
    chips,
    placements,
    quality,
    options: { unit: 'mm', uvMode: 'reel', uvScaleMM: 5, baseName: 'essai', material, textures, bin },
  });
  /** Tâches exécutées sur place, terminées dans le désordre comme avec de vrais workers. */
  const run: RunTask = async (task) => {
    const out = runTask(task);
    const first = task.type === 'obj' && (task as unknown as Task<'obj'>).from.chips === 0;
    await new Promise((r) => setTimeout(r, first ? 20 : 1));
    return out;
  };
  const order = placements.map((p, i) => ({ ...p, i })).sort((a, b) => a.model - b.model || a.i - b.i);
  const meshes = chips.map((c) => gridToMesh(buildChipGrid(c.params, c.seed, quality)));

  it('OBJ : identique au fichier écrit d’une traite', async () => {
    const steps: [number, number][] = [];
    const { file, stats } = await exportScene(request('obj'), run, (a, b) => steps.push([a, b]));
    const files = unzipSync(concatChunks(file.parts));
    expect(Object.keys(files)).toEqual(['essai.obj', 'essai.mtl']);
    const items: ExportItem[] = order.map((p) => ({ name: p.name, mesh: meshes[p.model], transform: p.transform }));
    const whole = strFromU8(writeOBJ(items, { unit: 'mm', uvMode: 'reel', uvScaleMM: 5, mtlName: 'essai.mtl' }));
    const text = strFromU8(files['essai.obj']);
    expect(text.slice(0, whole.length) === whole).toBe(true);
    // Suite du fichier : le bac, dont les faces ne se réfèrent qu'à ses propres sommets.
    const rest = text.slice(whole.length);
    expect(rest.startsWith('o bac\n')).toBe(true);
    const n = (text.match(/^v /gm) ?? []).length;
    const boxes = binBoxes(bin).length;
    const ids = [...rest.matchAll(/ (\d+)\/\d+\/\d+/g)].map((m) => +m[1]);
    expect(Math.min(...ids)).toBe(n - 8 * boxes + 1);
    expect(Math.max(...ids)).toBe(n);
    // Chaque matériau utilisé existe dans le MTL.
    const mtl = strFromU8(files['essai.mtl']);
    for (const [, name] of text.matchAll(/^usemtl (.*)$/gm)) expect(mtl).toContain(`newmtl ${name}\n`);
    expect(mtl.length).toBeGreaterThan(writeMTL().length);
    expect(stats).toEqual({ chips: 8, models: 3, vertices: n - 8 * boxes, quads: (whole.match(/^f /gm) ?? []).length });
    expect(steps.at(-1)).toEqual([steps.length, steps.length]);
    expect(file.size).toBe(file.parts.reduce((a, p) => a + p.length, 0));
  });

  it('OBJ : un modèle très répété est découpé en plusieurs parts, sans changer le fichier', async () => {
    const many = { ...request('obj'), chips: chips.slice(0, 1), placements: Array.from({ length: 400 }, (_, i) => ({ ...placements[i % 8], name: `c${i}`, model: 0 })) };
    const tasks: Task<'obj'>[] = [];
    const { stats } = await exportScene(many, async (task) => {
      if (task.type === 'obj') tasks.push(task as Task<'obj'>);
      // Le contenu ne compte pas ici, seulement le découpage.
      return { block: deflateBlock(new Uint8Array(1)), temper: [] } as never;
    });
    expect(tasks.length).toBeGreaterThan(1);
    const n = meshes[0].positions.length / 3;
    let chipsBefore = 0;
    for (const t of tasks) {
      expect(t.from.chips).toBe(chipsBefore);
      expect(t.from.positions).toBe(chipsBefore * n);
      expect(t.copies.length * n).toBeLessThanOrEqual(700_000);
      chipsBefore += t.copies.length;
    }
    expect(chipsBefore).toBe(400);
    expect(stats.vertices).toBe(400 * n);
  });

  it('GLB : identique au fichier écrit d’une traite', async () => {
    const { file, stats } = await exportScene(request('glb'), run);
    const w = new GlbWriter({ unit: 'mm', uvMode: 'reel', uvScaleMM: 5, rootName: 'essai', finish });
    meshes.forEach((m, k) => w.addModel(`modele_00${k + 1}`, m, order.filter((p) => p.model === k)));
    w.addBoxes('bac', binBoxes(bin));
    expect(Buffer.compare(concatChunks(file.parts), concatChunks(w.finish()))).toBe(0);
    expect(stats.vertices).toBe(meshes.reduce((a, m) => a + m.positions.length / 3, 0));
  });

  it('textures : une tâche par type de face, rangées dans l’archive et référencées par le MTL', async () => {
    const seen: string[] = [];
    const fake: RunTask = async (task) => {
      if (task.type !== 'texture') return runTask(task);
      const t = task as unknown as Task<'texture'>;
      seen.push(t.kind);
      expect(t.format).toBe('exr');
      expect(t.spec).toEqual(textureSpec(chips[0].params, finish, 5));
      return { relief: storedBlock(bytes(50, 1)), roughness: storedBlock(bytes(60, 2)) } as never;
    };
    const { file } = await exportScene(request('obj', true), fake);
    const files = unzipSync(concatChunks(file.parts));
    expect(seen).toEqual(['coupe', 'libre', 'rupture']);
    const mtl = strFromU8(files['essai.mtl']);
    const used = [...mtl.matchAll(/^map_\S+ (?:-bm 1 )?(.*)$/gm)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const f of used) expect(Object.keys(files)).toContain(f);
  });

  it('STEP : une seule tâche, fichier lisible et complet', async () => {
    const { file, stats } = await exportScene(request('step'), run);
    const text = strFromU8(concatChunks(file.parts));
    expect(text.startsWith('ISO-10303-21;')).toBe(true);
    for (const p of placements) expect(text).toContain(`'${p.name}'`);
    expect(stats.models).toBe(3);
  });

  it('une tâche qui échoue fait échouer l’export', async () => {
    await expect(exportScene(request('glb'), async (task) => (task.type === 'glb' ? Promise.reject(new Error('mémoire')) : runTask(task)))).rejects.toThrow('mémoire');
  });

  it('les tampons d’un résultat sont transférés une seule fois', () => {
    const a = new Float32Array(4);
    expect(transferables({ ok: true, output: { x: a, y: [a.subarray(1), 'texte', null], z: new Uint8Array(2) } }).length).toBe(2);
  });
});

describe('répartition entre les workers', () => {
  class FakeWorker implements WorkerLike {
    static all: FakeWorker[] = [];
    task: Task | null = null;
    dead = false;
    onmessage: WorkerLike['onmessage'] = null;
    onerror: WorkerLike['onerror'] = null;
    onmessageerror: WorkerLike['onmessageerror'] = null;
    constructor() {
      FakeWorker.all.push(this);
    }
    postMessage(task: Task) {
      expect(this.task).toBeNull();
      this.task = task;
    }
    terminate() {
      this.dead = true;
    }
    reply(r: Partial<TaskReply> = {}) {
      const task = this.task;
      this.task = null;
      this.onmessage?.call(this as never, { data: { ok: true, output: task, ...r } } as MessageEvent);
    }
  }
  const setup = (size: number) => {
    FakeWorker.all = [];
    return new WorkerPool(() => new FakeWorker(), size);
  };
  const task = (id: number) => ({ type: 'mesh', id }) as unknown as Task<'mesh'>;
  const active = () => FakeWorker.all.filter((w) => w.task && !w.dead).map((w) => (w.task as unknown as { id: number }).id);

  it('crée les workers à la demande et réutilise les libres', async () => {
    const pool = setup(3);
    const batch = { cancelled: false };
    const first = pool.run(task(1), 'preview', batch);
    expect(FakeWorker.all.length).toBe(1);
    FakeWorker.all[0].reply();
    expect(await first).toEqual(task(1));
    void pool.run(task(2), 'preview', batch);
    expect(FakeWorker.all.length).toBe(1);
    for (let i = 3; i < 9; i++) void pool.run(task(i), 'preview', batch);
    expect(FakeWorker.all.length).toBe(3);
    expect(active()).toEqual([2, 3, 4]);
  });

  it('un export laisse toujours un worker à l’aperçu, qui passe devant', () => {
    const pool = setup(3);
    const batch = { cancelled: false };
    for (let i = 0; i < 6; i++) void pool.run(task(i), 'export', batch);
    expect(active()).toEqual([0, 1]);
    void pool.run(task(100), 'preview', batch);
    void pool.run(task(101), 'preview', batch);
    expect(active()).toEqual([0, 1, 100]);
    FakeWorker.all[0].reply();
    expect(active()).toEqual([101, 1, 100]);
    FakeWorker.all[2].reply();
    expect(active()).toEqual([101, 1, 2]);
  });

  it('un lot abandonné n’est plus calculé, et ses résultats tardifs sont ignorés', async () => {
    const pool = setup(2);
    const old = { cancelled: false };
    const runs = [1, 2, 3, 4].map((i) => pool.run(task(i), 'preview', old).catch((e) => e));
    old.cancelled = true;
    const fresh = pool.run(task(9), 'preview', { cancelled: false });
    expect(await runs[2]).toBeInstanceOf(Cancelled);
    FakeWorker.all[1].reply();
    expect(await runs[1]).toBeInstanceOf(Cancelled);
    expect(active()).toEqual([1, 9]);
    FakeWorker.all[1].reply();
    expect(await fresh).toEqual(task(9));
  });

  it('erreur de calcul : le worker reste ; worker perdu : un autre prend la suite', async () => {
    const pool = setup(2);
    const batch = { cancelled: false };
    const runs = [1, 2, 3].map((i) => pool.run(task(i), 'preview', batch).catch((e: Error) => e.message));
    FakeWorker.all[0].reply({ ok: false, message: 'forme impossible' } as Partial<TaskReply>);
    expect(await runs[0]).toBe('forme impossible');
    expect(active()).toEqual([3, 2]);
    FakeWorker.all[1].onerror?.call(null as never, { message: 'perdu' } as ErrorEvent);
    expect(await runs[1]).toBe('perdu');
    expect(FakeWorker.all[1].dead).toBe(true);
    void pool.run(task(4), 'preview', batch);
    expect(FakeWorker.all.length).toBe(3);
    expect(active()).toEqual([3, 4]);
  });

  it('taille du pool : un par cœur, entre 2 et 8 workers', () => {
    expect([undefined, 1, 2, 4, 8, 32].map(poolSize)).toEqual([4, 2, 2, 4, 8, 8]);
  });
});

describe('physique dans un worker', () => {
  const models = [1, 2, 3].map((s) => gridToMesh(buildChipGrid(composePreset({ material: 'acier', process: 'tournage', form: '6.2' }), s, { ...PREVIEW_QUALITY, maxVertices: 2500 })));
  const meshes = Array.from({ length: 40 }, (_, i) => models[i % 3]);

  it('n’envoie chaque modèle qu’une fois, et retrouve les copeaux', () => {
    const pile = packPile(meshes);
    expect(pile.models.length).toBe(3);
    unpackPile(pile).forEach((c, i) => expect(c.colliders).toBe(meshes[i].colliders));
    const tr = [{ q: [0.1, 0.2, 0.3, 0.9], t: [1e-3, -5, 1 / 3] }, { q: [0, 0, 0, 1], t: [7, 8, 9] }] as Parameters<typeof packTransforms>[0];
    expect(unpackTransforms(packTransforms(tr))).toEqual(tr);
  });

  it('même tas à chaque fois, quel que soit le rythme d’affichage', async () => {
    let frames = 0;
    const a = await simulatePile(unpackPile(packPile(meshes)), { seed: 4, spread: 0 });
    const b = await simulatePile(meshes, {
      seed: 4,
      spread: 0,
      onFrame: (read) => {
        frames++;
        expect(read().length).toBe(40);
      },
    });
    expect(frames).toBeGreaterThan(0);
    expect(b).toEqual(a);
  }, 60_000);

  it('s’interrompt dès qu’on le demande', async () => {
    let end: PileEnd | undefined;
    const signal = { cancelled: false };
    await simulatePile(meshes, { seed: 4, spread: 0, signal, onFrame: () => (signal.cancelled = true), onEnd: (e) => (end = e) });
    expect(end?.reason).toBe('annule');
  }, 60_000);

  it('dans un bac, aucun copeau ne traverse les parois ni le fond', async () => {
    const bin = binGeometry({ length: 30, width: 20, height: 25 }, [3]);
    const tr = await simulatePile(meshes, { seed: 4, spread: 0, bin });
    for (const { t } of tr) {
      expect(t[1]).toBeGreaterThan(-0.5);
      if (t[1] < bin.height) {
        expect(Math.abs(t[0])).toBeLessThan(bin.length / 2 + 0.5);
        expect(Math.abs(t[2])).toBeLessThan(bin.width / 2 + 0.5);
      }
    }
  }, 60_000);
});
