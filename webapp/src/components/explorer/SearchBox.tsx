'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search } from 'lucide-react';
import { explorer, shortHash, type SearchResult } from '@/lib/explorer';
import { CHAIN_BY_ID } from '@/lib/chains';

/** Search a block hash (or prefix) across all 7 chains, or a height on every chain. */
export function SearchBox() {
  const router = useRouter();
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<SearchResult | null>(null);
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const query = q.trim();
    if (!query) return;
    if (!/^\d+$/.test(query) && query.length < 8) {
      setError('Enter a block height or at least 8 hash characters');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const r = await explorer.search(query);
      if (r.results.length === 1) {
        const hit = r.results[0];
        router.push(`/explorer/${hit.chain}/block?id=${hit.hash}`);
        return;
      }
      setRes(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <form onSubmit={submit} className="flex gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-ghost-muted" />
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder="Block hash or height"
            className="w-full bg-ghost-darker border border-ghost-border rounded-lg pl-9 pr-3 py-2.5 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none"
          />
        </div>
        <button type="submit" disabled={busy}
          className="px-4 rounded-lg border border-ghost-cyan/40 text-ghost-cyan font-mono text-sm hover:bg-ghost-cyan/10 disabled:opacity-50">
          {busy ? '…' : 'Search'}
        </button>
      </form>
      {error && <p className="text-ghost-red font-mono text-xs">{error}</p>}
      {res && (
        <div className="bg-ghost-darker border border-ghost-border rounded-lg p-3 font-mono text-xs">
          {res.results.length === 0 ? (
            <span className="text-ghost-muted">No block matches “{res.query}”.</span>
          ) : (
            <ul className="space-y-1">
              {res.results.map(r => (
                <li key={`${r.chain}-${r.index}`}>
                  <button onClick={() => router.push(`/explorer/${r.chain}/block?id=${r.hash}`)} className="hover:underline text-left">
                    <span style={{ color: CHAIN_BY_ID[r.chain].color }}>{CHAIN_BY_ID[r.chain].name}</span>
                    <span className="text-ghost-muted"> #{r.index} · </span>
                    <span className="text-ghost-text">{shortHash(r.hash)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
