/**
 * Can the oracle stream straight from a host's Ollama URL?
 *
 * A host reports the URL of ITS OWN Ollama. Loopback ("localhost:11434") and
 * private/LAN/CGNAT/Tailscale addresses name a machine relative to the HOST, so
 * from the oracle they either fail (host behind NAT) or — worse — silently reach a
 * different machine (the oracle's own Ollama on localhost), which would bill and
 * credit a host for work it never did.
 *
 * Only public addresses are trusted for direct streaming. Every other host is
 * served through the pull queue: the agent polls /api/nodes/jobs, runs the job on
 * its own Ollama and posts the result back — which works behind any router.
 *
 * HOST_DIRECT_PRIVATE=1 re-enables private addresses for a self-hosted cluster
 * where the oracle really does share a LAN with its hosts (never loopback).
 */

const PRIVATE_V4: Array<[number, number]> = [
  [ip4('10.0.0.0'), 8],
  [ip4('172.16.0.0'), 12],
  [ip4('192.168.0.0'), 16],
  [ip4('100.64.0.0'), 10],   // CGNAT + Tailscale
  [ip4('169.254.0.0'), 16],  // link-local
  [ip4('0.0.0.0'), 8],
];

function ip4(s: string): number {
  const p = s.split('.').map(Number);
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inV4(addr: string, base: number, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ip4(addr) & mask) >>> 0) === ((base & mask) >>> 0);
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || h === '::'
    || /^127\.\d+\.\d+\.\d+$/.test(h) || h.startsWith('::ffff:127.');
}

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal') || h.endsWith('.ts.net')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return PRIVATE_V4.some(([b, n]) => inV4(h, b, n));
  if (h.includes(':')) return h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80');
  return !h.includes('.'); // bare hostname = local name
}

/** True only when streaming from this URL reaches the host that reported it. */
export function isDirectlyReachable(url: string | null | undefined): boolean {
  if (!url) return false;
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    host = u.hostname;
  } catch {
    return false;
  }
  if (isLoopbackHost(host)) return false;
  if (isPrivateHost(host)) return process.env.HOST_DIRECT_PRIVATE === '1';
  return true;
}

/** Sanitize a model list an agent reports about its own Ollama. */
export function sanitizeModelList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out = v.filter((m): m is string => typeof m === 'string' && /^[\w.:\/-]{1,80}$/.test(m));
  return [...new Set(out)].slice(0, 64);
}
