/**
 * Hosts run models on their own machine. The oracle never connects to a host: agents pull their
 * jobs, so no address from a host or a user is ever fetched from here.
 */

/** Sanitize a model list an agent reports about its own Ollama. */
export function sanitizeModelList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out = v.filter((m): m is string => typeof m === 'string' && /^[\w.:\/-]{1,80}$/.test(m)
    && !/[:-]cloud$/.test(m));   // Ollama's cloud models don't run on the host
  return [...new Set(out)].slice(0, 64);
}
