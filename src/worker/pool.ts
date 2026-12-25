import type { Task, TaskOutput, TaskReply, TaskType } from './protocol';

/** Usage d'une tâche, par ordre de priorité : aperçu, aperçu de plage, export. */
export type Lane = 'preview' | 'ghost' | 'export';
const PRIORITY: readonly Lane[] = ['preview', 'ghost', 'export'];

/** Lot de tâches abandonnable d'un coup : celles qui n'ont pas commencé ne seront pas calculées. */
export interface Batch {
  cancelled: boolean;
}

export class Cancelled extends Error {
  constructor() {
    super('Calcul abandonné');
  }
}

/** Ce que le pool utilise d'un Worker (remplaçable dans les tests). */
export type WorkerLike = Pick<Worker, 'postMessage' | 'terminate' | 'onmessage' | 'onerror' | 'onmessageerror'>;

interface Job {
  task: Task;
  lane: Lane;
  batch: Batch;
  resolve: (output: never) => void;
  reject: (e: Error) => void;
}

interface Slot {
  worker: WorkerLike;
  job: Job | null;
}

/**
 * Workers de calcul, créés à la demande : chaque tâche va au premier libre. Un export n'occupe
 * jamais tous les workers, pour que l'aperçu reste réactif.
 */
export class WorkerPool {
  private readonly slots: Slot[] = [];
  private queue: Job[] = [];

  constructor(
    private readonly create: () => WorkerLike,
    readonly size: number,
  ) {}

  run<K extends TaskType>(task: Task<K>, lane: Lane, batch: Batch): Promise<TaskOutput<K>> {
    return new Promise((resolve, reject) => {
      this.queue.push({ task: task as Task, lane, batch, resolve: resolve as Job['resolve'], reject });
      this.pump();
    });
  }

  private pump(): void {
    this.queue = this.queue.filter((job) => {
      if (job.batch.cancelled) job.reject(new Cancelled());
      return !job.batch.cancelled;
    });
    for (;;) {
      const exports = this.slots.filter((s) => s.job?.lane === 'export').length;
      const lane = PRIORITY.find((l) => (l !== 'export' || exports < Math.max(1, this.size - 1)) && this.queue.some((j) => j.lane === l));
      if (!lane) return;
      const slot = this.slots.find((s) => !s.job) ?? this.spawn();
      if (!slot) return;
      const [job] = this.queue.splice(this.queue.findIndex((j) => j.lane === lane), 1);
      slot.job = job;
      slot.worker.postMessage(job.task);
    }
  }

  private spawn(): Slot | null {
    if (this.slots.length >= this.size) return null;
    const slot: Slot = { worker: this.create(), job: null };
    slot.worker.onmessage = (ev: MessageEvent<TaskReply>) => {
      const job = slot.job;
      slot.job = null;
      if (job) {
        if (job.batch.cancelled) job.reject(new Cancelled());
        else if (ev.data.ok) job.resolve(ev.data.output as never);
        else job.reject(new Error(ev.data.message));
      }
      this.pump();
    };
    // Worker perdu (chargement impossible, mémoire épuisée) : la tâche échoue, un autre prendra la suite.
    const lost = (message: string) => {
      const job = slot.job;
      slot.job = null;
      slot.worker.terminate();
      this.slots.splice(this.slots.indexOf(slot), 1);
      job?.reject(new Error(message));
      this.pump();
    };
    slot.worker.onerror = (e) => lost(e.message || 'Erreur du worker');
    slot.worker.onmessageerror = () => lost('Résultat illisible');
    this.slots.push(slot);
    return slot;
  }
}

/** Nombre de workers : un par cœur (un export en laisse un libre) ; au-delà de 8, la mémoire limite plus que le calcul. */
export function poolSize(cores: number | undefined): number {
  return Math.min(8, Math.max(2, cores || 4));
}
