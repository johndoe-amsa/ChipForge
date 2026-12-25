/// <reference lib="webworker" />
import { simulatePile } from '../physics/pile';
import { packTransforms, unpackPile, type PhysicsReply, type PhysicsRequest } from './physicsProtocol';

/** Worker de physique : la chute du tas se calcule sans jamais bloquer l'interface. */

const ctx = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: PhysicsReply, transfer: Transferable[] = []) => ctx.postMessage(msg, transfer);

/** Simulations en cours. `ready` : l'interface attend une nouvelle image. */
const runs = new Map<number, { cancelled: boolean; ready: boolean }>();

ctx.onmessage = (ev: MessageEvent<PhysicsRequest>) => {
  const msg = ev.data;
  const run = runs.get(msg.id);
  if (msg.type === 'cancel') {
    if (run) run.cancelled = true;
  } else if (msg.type === 'ready') {
    if (run) run.ready = true;
  } else void simulate(msg);
};

async function simulate({ id, pile, options }: Extract<PhysicsRequest, { type: 'simulate' }>): Promise<void> {
  const run = { cancelled: false, ready: true };
  runs.set(id, run);
  try {
    const final = await simulatePile(unpackPile(pile), {
      ...options,
      signal: run,
      onFrame: (read, progress) => {
        if (!run.ready) return;
        run.ready = false;
        const transforms = packTransforms(read());
        post({ type: 'frame', id, transforms, progress }, [transforms.buffer as ArrayBuffer]);
      },
    });
    if (run.cancelled) return;
    const transforms = packTransforms(final);
    post({ type: 'done', id, transforms }, [transforms.buffer as ArrayBuffer]);
  } catch (e) {
    if (!run.cancelled) post({ type: 'error', id, message: String((e as Error)?.message ?? e) });
  } finally {
    runs.delete(id);
  }
}
