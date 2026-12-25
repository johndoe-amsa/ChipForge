/// <reference lib="webworker" />
import { transferables, type Task, type TaskReply } from './protocol';
import { runTask } from './tasks';

/** Worker de calcul : une tâche à la fois (voir pool.ts), hors du thread d'interface. */

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (ev: MessageEvent<Task>) => {
  let reply: TaskReply;
  try {
    reply = { ok: true, output: runTask(ev.data) };
  } catch (e) {
    reply = { ok: false, message: String((e as Error)?.message ?? e) };
  }
  ctx.postMessage(reply, transferables(reply));
};
