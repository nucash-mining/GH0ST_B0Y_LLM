'use client';
import { apiFetch } from './api';
import { newKeyPair, openReply, sealJson, isPubKey, type ChatTurn } from './wattx-seal';
import type { JobUsage } from './live-hardware';

export type ChatHost = { id: string; name: string; pubKey: string; model: string; fingerprint: string };
export type ChatAnswer = {
  content: string; model: string; tokensUsed: number; host: ChatHost;
  usage?: { inputTokens: number; outputTokens: number; credits: number; costUsd: number; paidBy?: string }; hardware: JobUsage | null;
};
const TIMEOUT_MS = 10 * 60_000;

async function json(r: Response) {
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error ?? `Request failed (${r.status})`), { retry: !!d.retry });
  return d;
}
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((ok, no) => {
  const stop = () => { clearTimeout(t); no(new DOMException('Stopped', 'AbortError')); };
  const t = setTimeout(() => { signal.removeEventListener('abort', stop); ok(); }, ms);
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
});

/** Encrypts one message to the host that will answer it, waits for the encrypted answer and opens it. */
export async function askNetwork(o: {
  messages: ChatTurn[]; model: string; memory?: string; own: boolean; private: boolean; signal: AbortSignal;
  onHost: (h: ChatHost) => void;
}): Promise<ChatAnswer> {
  const key = newKeyPair();   // used for this message only
  const rid = crypto.randomUUID();
  let host: ChatHost, jobId: string;
  for (let attempt = 0; ; attempt++) {
    host = await json(await apiFetch(`/api/chat/host?model=${encodeURIComponent(o.model)}&own=${o.own ? 1 : 0}`, { signal: o.signal }));
    if (!isPubKey(host.pubKey)) throw new Error('The host has no valid encryption key');
    const sealed = await sealJson(key.priv, host.pubKey, { v: 1, t: 'req', rid, model: host.model, ts: Date.now(), messages: o.messages, memory: o.memory || undefined });
    try {
      ({ jobId } = await json(await apiFetch('/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: o.signal,
        body: JSON.stringify({ sealed, clientPub: key.pub, hostId: host.id, hostPub: host.pubKey, model: host.model, private: o.private }),
      })));
      break;
    } catch (e) {
      if (!(e as { retry?: boolean }).retry || attempt >= 2) throw e;   // the host restarted with a new key
    }
  }
  o.onHost(host);

  const url = `/api/chat/poll?jobId=${jobId}`;
  const erase = () => { void apiFetch(url, { method: 'DELETE' }).catch(() => {}); };
  try {
    for (const end = Date.now() + TIMEOUT_MS; Date.now() < end;) {
      await wait(1_500, o.signal);
      const r = await apiFetch(url, { signal: o.signal }).catch(e => { if (o.signal.aborted) throw e; return null; });
      if (!r || r.status === 429 || r.status >= 500) continue;   // a short network problem: keep waiting
      const d = await json(r);
      if (d.status === 'failed') throw new Error(`${host.name} could not answer. Send the message again.`);
      if (d.status !== 'completed') continue;
      if (!d.sealedResult) throw new Error('This answer was already collected');
      const reply = await openReply(key.priv, host.pubKey, d.sealedResult, rid);
      return { content: reply.content, model: d.model, tokensUsed: d.tokensUsed ?? 0, host, usage: d.usage ?? undefined, hardware: d.hardware };
    }
    throw new Error('No answer in time. Try again when more computers are online.');
  } finally { erase(); }   // delivered, failed or stopped: the oracle drops the ciphertext
}
