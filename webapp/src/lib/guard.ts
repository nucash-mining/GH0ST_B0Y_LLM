/** guard.ts — input limits shared by the API routes. */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';

export const LOCAL_OLLAMA = 'http://127.0.0.1:11434';

/** One value for the whole server process (Next bundles each route separately). */
export function shared<T>(key: string, make: () => T): T {
  const g = globalThis as unknown as Record<string, T | undefined>;
  return (g[`__gb_${key}`] ??= make());
}

/** Reads a JSON object of at most `maxBytes`. Stops reading as soon as it is larger. */
export async function readJson(req: Request, maxBytes = 16_384): Promise<{ body: Record<string, unknown> } | { error: Response }> {
  const bad = (error: string, status: number) => ({ error: Response.json({ error }, { status }) });
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return bad('Send JSON', 415);
  if (Number(req.headers.get('content-length') ?? 0) > maxBytes) return bad('Request is too large', 413);
  const reader = req.body?.getReader();
  if (!reader) return bad('Empty request', 400);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); return bad('Request is too large', 413); }
    parts.push(value);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('Send a JSON object', 400);
    return { body: v as Record<string, unknown> };
  } catch { return bad('Invalid JSON', 400); }
}

type Hits = { n: number; reset: number };
/** Fixed-window limit. False when the caller is over it. */
export function allow(key: string, max: number, windowMs = 60_000): boolean {
  const map = shared('rate', () => new Map<string, Hits>());
  const now = Date.now();
  if (map.size > 20_000) for (const [k, h] of map) if (h.reset < now) map.delete(k);
  const h = map.get(key);
  if (!h || h.reset < now) { map.set(key, { n: 1, reset: now + windowMs }); return true; }
  return ++h.n <= max;
}
export const tooMany = () => Response.json({ error: 'Too many requests. Wait a minute and try again.' }, { status: 429, headers: { 'Retry-After': '60' } });

/** The server listens on loopback behind Cloudflare, which sets this header itself. */
export const clientIp = (req: Request | NextRequest) => req.headers.get('cf-connecting-ip')?.slice(0, 64) ?? 'local';

/** Plain one-line text for names and hardware labels that other people will see. */
export function cleanText(v: unknown, max = 80): string | undefined {
  if (typeof v !== 'string') return undefined;
  return v.normalize('NFKC').replace(/[^\p{L}\p{N} .,:;()\[\]@#+/_'&-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max) || undefined;
}
export function cleanInt(v: unknown, max: number): number | undefined {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(max, Math.round(n)) : undefined;
}
export const cleanNum = (v: unknown, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(max, v) : null;
export const cleanAddress = (v: unknown): `0x${string}` | undefined =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? v as `0x${string}` : undefined;

export function secretEquals(given: string | null, wanted: string | undefined): boolean {
  if (!given || !wanted) return false;
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(given), h(wanted));
}
