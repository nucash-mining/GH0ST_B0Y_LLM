/** job-wait.ts — a host's request for work stays open, so a message reaches it the moment it is sent. */
import { shared } from './guard';

const waiting = () => shared('jobWaiters', () => new Map<string, Set<() => void>>());

export function wakeHost(nodeId: string): void {
  for (const go of [...(waiting().get(nodeId) ?? [])]) go();
}

/** Resolves when a job for this host may be there, after `ms`, or when the host hangs up. */
export function waitForJob(nodeId: string, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(done => {
    const set = waiting().get(nodeId) ?? new Set<() => void>();
    waiting().set(nodeId, set);
    const go = () => {
      clearTimeout(timer); signal.removeEventListener('abort', go); set.delete(go);
      if (!set.size && waiting().get(nodeId) === set) waiting().delete(nodeId);
      done();
    };
    const timer = setTimeout(go, ms);
    set.add(go);
    if (signal.aborted) go(); else signal.addEventListener('abort', go, { once: true });
  });
}
