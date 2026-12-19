'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { explorer, shortHash, timeAgo, type ChainOverview } from '@/lib/explorer';
import { CHAINS, CHAIN_BY_ID } from '@/lib/chains';
import { SearchBox } from '@/components/explorer/SearchBox';

export default function ExplorerHome() {
  const [data, setData] = useState<ChainOverview | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    const load = () => explorer.overview().then(d => alive && setData(d)).catch(e => alive && setError(e.message));
    load();
    const id = setInterval(load, 15_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const byId = Object.fromEntries((data?.chains ?? []).map(c => [c.chain, c]));
  const totalHeight = data?.chains.reduce((a, c) => a + c.height, 0) ?? 0;
  const total24h = data?.chains.reduce((a, c) => a + c.blocks24h, 0) ?? 0;

  return (
    <div className="max-w-6xl mx-auto px-4 py-10 space-y-8">
      <header className="space-y-2">
        <div className="text-xs font-mono text-ghost-purple tracking-widest uppercase">Genesis Explorer</div>
        <h1 className="text-3xl font-mono font-bold text-ghost-text">Seven chains, one genesis</h1>
        <p className="text-ghost-muted font-mono text-xs break-all">
          Genesis {data?.genesis_hash ?? '…'}
          {data && <> · {totalHeight.toLocaleString()} blocks total · {total24h.toLocaleString()} in the last 24h</>}
        </p>
      </header>

      <SearchBox />

      {error && <p className="text-ghost-red font-mono text-xs">{error}</p>}

      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {CHAINS.map(meta => {
          const c = byId[meta.id];
          return (
            <Link key={meta.id} href={`/explorer/${meta.id}`}
              className="group bg-ghost-card border border-ghost-border rounded-xl p-5 hover:border-[var(--c)] transition-colors"
              style={{ ['--c' as string]: meta.color }}>
              <div className="flex items-center justify-between">
                <div>
                  <div className="font-mono font-bold" style={{ color: meta.color }}>{meta.name}</div>
                  <div className="font-mono text-[11px] text-ghost-muted">{meta.symbol} · ⛓ WATTx {meta.wattxAlgo}</div>
                </div>
                <span className={`w-2 h-2 rounded-full ${c ? 'animate-pulse' : ''}`}
                  style={{ backgroundColor: c ? meta.color : '#4a4a6a' }} />
              </div>
              <div className="grid grid-cols-2 gap-2 mt-4 font-mono">
                <div>
                  <div className="text-[11px] text-ghost-muted uppercase">Height</div>
                  <div className="text-lg text-ghost-text font-bold">{c ? c.height.toLocaleString() : '—'}</div>
                </div>
                <div>
                  <div className="text-[11px] text-ghost-muted uppercase">24h blocks</div>
                  <div className="text-lg text-ghost-text font-bold">{c ? c.blocks24h.toLocaleString() : '—'}</div>
                </div>
              </div>
              <div className="mt-3 pt-3 border-t border-ghost-border font-mono text-[11px] text-ghost-muted truncate">
                {c?.latest
                  ? <>tip #{c.latest.index} · {c.latest.action} · {timeAgo(c.latest.timestamp)} · {shortHash(c.latest.hash, 6)}</>
                  : meta.tagline}
              </div>
            </Link>
          );
        })}
        <Link href="/stats"
          className="bg-ghost-card border border-dashed border-ghost-border rounded-xl p-5 hover:border-ghost-cyan transition-colors flex flex-col justify-center">
          <div className="font-mono font-bold text-ghost-cyan">Network hardware →</div>
          <div className="font-mono text-[11px] text-ghost-muted mt-1">Capacity, usage and what the network needs most.</div>
        </Link>
      </div>

      {!data && !error && <p className="text-ghost-cyan font-mono text-xs animate-pulse">Syncing with {CHAIN_BY_ID.cpu.name}…{CHAIN_BY_ID.output.name}</p>}
    </div>
  );
}
