import type { ChipMesh } from '../core/geometry/mesh';
import type { QualitySettings } from '../core/params';
import type { RigidTransform } from '../core/export/transform';
import type { PileOptions } from '../physics/pile';
import { exportScene, type RunTask } from './exporter';
import { packPile, unpackTransforms, type PhysicsReply, type PhysicsRequest } from './physicsProtocol';
import { Cancelled, poolSize, WorkerPool, type Batch } from './pool';
import type { ChipSpec, ExportedFile, ExportRequest, ExportStats, Task, TaskOutput } from './protocol';

/** Accès de l'interface aux calculs : tout se fait dans des workers. */

type Progress = (done: number, total: number) => void;

const pool = new WorkerPool(() => new Worker(new URL('./geometry.worker.ts', import.meta.url), { type: 'module' }), poolSize(navigator.hardwareConcurrency));
const current: Partial<Record<'preview' | 'ghost', Batch>> = {};

/**
 * Maillages des copeaux, calculés en parallèle. Une nouvelle demande du même usage abandonne la
 * précédente, qui renvoie alors null.
 */
export async function generateMeshes(lane: 'preview' | 'ghost', chips: ChipSpec[], quality: QualitySettings, progress?: Progress): Promise<{ meshes: ChipMesh[]; ms: number } | null> {
  const t0 = performance.now();
  if (current[lane]) current[lane].cancelled = true;
  const batch: Batch = (current[lane] = { cancelled: false });
  let done = 0;
  try {
    const meshes = await Promise.all(
      chips.map(async (spec) => {
        const mesh = await pool.run<'mesh'>({ type: 'mesh', spec, quality }, lane, batch);
        progress?.(++done, chips.length);
        return mesh;
      }),
    );
    return batch.cancelled ? null : { meshes, ms: performance.now() - t0 };
  } catch (e) {
    const superseded = batch.cancelled || e instanceof Cancelled;
    batch.cancelled = true;
    if (superseded) return null;
    throw e;
  }
}

/** Textures du dernier export : elles ne dépendent que de la matière et de la surface, pas du copeau. */
let lastTextures = new Map<string, Promise<TaskOutput<'texture'>>>();

export async function exportFile(req: ExportRequest, progress?: Progress): Promise<{ file: ExportedFile; stats: ExportStats; ms: number }> {
  const t0 = performance.now();
  const batch: Batch = { cancelled: false };
  try {
    const textures: typeof lastTextures = new Map();
    const run: RunTask = (task) => {
      if (task.type !== 'texture') return pool.run(task, 'export', batch);
      const key = JSON.stringify(task);
      const made = lastTextures.get(key) ?? pool.run<'texture'>(task as Task<'texture'>, 'export', batch);
      textures.set(key, made);
      return made as Promise<never>;
    };
    const res = await exportScene(req, run, progress);
    if (textures.size) lastTextures = textures;
    return { ...res, ms: performance.now() - t0 };
  } finally {
    // Après un échec, les tâches restantes ne servent plus à rien.
    batch.cancelled = true;
  }
}

let physics: Worker | null = null;
let nextRun = 1;

/**
 * Chute physique dans son propre worker : l'interface reste fluide, et la simulation n'attend jamais
 * l'affichage. Renvoie null si `signal` l'interrompt.
 */
export function simulate(
  meshes: ChipMesh[],
  options: Omit<PileOptions, 'onFrame' | 'onEnd' | 'signal'>,
  signal: AbortSignal,
  onFrame: (transforms: RigidTransform[], progress: number) => void,
): Promise<RigidTransform[] | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve(null);
    const worker = (physics ??= new Worker(new URL('./physics.worker.ts', import.meta.url), { type: 'module' }));
    const id = nextRun++;
    const send = (msg: PhysicsRequest) => worker.postMessage(msg);
    const close = () => {
      worker.removeEventListener('message', receive);
      worker.removeEventListener('error', fail);
      signal.removeEventListener('abort', abort);
    };
    const receive = (ev: MessageEvent<PhysicsReply>) => {
      const msg = ev.data;
      if (msg.id !== id) return;
      if (msg.type === 'frame') {
        onFrame(unpackTransforms(msg.transforms), msg.progress);
        // Image suivante demandée une fois celle-ci affichée.
        requestAnimationFrame(() => send({ type: 'ready', id }));
        return;
      }
      close();
      if (msg.type === 'done') resolve(unpackTransforms(msg.transforms));
      else reject(new Error(msg.message));
    };
    const fail = (e: ErrorEvent) => {
      close();
      worker.terminate();
      if (physics === worker) physics = null;
      reject(new Error(e.message || 'Erreur du worker'));
    };
    const abort = () => {
      close();
      send({ type: 'cancel', id });
      resolve(null);
    };
    worker.addEventListener('message', receive);
    worker.addEventListener('error', fail);
    signal.addEventListener('abort', abort);
    send({ type: 'simulate', id, pile: packPile(meshes), options });
  });
}
