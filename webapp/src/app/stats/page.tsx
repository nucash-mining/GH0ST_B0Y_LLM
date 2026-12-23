'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { explorer, timeAgo } from '@/lib/explorer';
import { COMPONENT_BY_ID, fmtQty, fmtUsd, type MarketSnapshot } from '@/lib/hardware-pricing';
import { chainForComponent, CHAIN_BY_ID } from '@/lib/chains';
import { Stat, CapacityBar, CoverageBadge } from '@/components/explorer/Viz';
import { ModelAvailability } from '@/components/explorer/ModelAvailability';
import { ModelUpgrades } from '@/components/explorer/ModelUpgrades';

const REFRESH_MS = 30_000;

export default function StatsPage() {
  const [m, setM] = useState<MarketSnapshot | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    const load = () =>
      explorer.market()
        .then(d => { if (alive) { setM(d); setError(''); } })
        .catch(e => { if (alive) setError(e.message); });
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => { alive = false; clearInterval(id); };
  }, []);

  if (!m) {
    return (
      <div className="max-w-6xl mx-auto px-4 py-16 text-center font-mono text-sm">
        {error ? <span className="text-ghost-red">{error}</span> : <span className="text-ghost-cyan animate-pulse">Reading network…</span>}
      </div>
    );
  }

  const top = m.components.find(c => c.id === m.mostNeeded[0])!;
  const topDef = COMPONENT_BY_ID[top.id];

  return (
    <div className="max-w-6xl mx-auto px-4 py-10 space-y-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="text-xs font-mono text-ghost-cyan tracking-widest uppercase">Network Hardware</div>
          <h1 className="text-3xl font-mono font-bold text-ghost-text mt-1">Capacity &amp; Demand</h1>
          <p className="text-ghost-muted font-mono text-xs mt-2">
            Live from the oracle · updated {timeAgo(m.generatedAt)} · refreshes every 30s
          </p>
        </div>
        <Link href="/contribute" className="font-mono text-sm px-4 py-2 rounded-lg border border-ghost-green/40 text-ghost-green hover:bg-ghost-green/10">
          Provide hardware →
        </Link>
      </header>

      {error && <p className="text-ghost-red font-mono text-xs">Last refresh failed: {error}</p>}

      {/* Headline numbers */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Nodes online" value={`${m.nodes.online} / ${m.nodes.total}`} sub={`${m.nodes.busy} serving a job now`} color="#00f5ff" />
        <Stat label="Job queue" value={m.jobs.pending.toLocaleString()} sub={`${m.jobs.processing} processing · ${m.jobs.completed24h} done 24h`} color="#ff4fd8" />
        <Stat label="Job slots needed" value={m.jobs.slotsNeeded} sub={`avg ${m.jobs.avgConcurrent.toFixed(2)} concurrent (24h)`} color="#ffb020" />
        <Stat label="Provider pool 24h" value={fmtUsd(m.poolUsdPerDay)} sub={`${m.tokensUsed24h.toLocaleString()} tokens used`} color="#00ff88" />
      </section>

      {/* Most needed */}
      <section className="bg-ghost-card border border-ghost-border rounded-xl p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
          <div>
            <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text">Most needed</h2>
            <p className="text-ghost-muted font-mono text-xs mt-1">
              Ranked by coverage (online capacity ÷ what demand needs). Scarce components earn a bigger share of the pool.
            </p>
          </div>
          <div className="font-mono text-xs text-ghost-muted">
            Top need: <span style={{ color: chainForComponent(top.id).color }}>{topDef.label}</span>{' '}
            — short {fmtQty(Math.max(0, top.needed - top.online), topDef.unit)}
          </div>
        </div>
        <ol className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {m.mostNeeded.map((id, i) => {
            const c = m.components.find(x => x.id === id)!;
            const def = COMPONENT_BY_ID[id];
            const chain = chainForComponent(id);
            return (
              <li key={id} className="rounded-lg border border-ghost-border bg-ghost-darker p-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs text-ghost-muted">#{i + 1}</span>
                  <CoverageBadge coverage={c.coverage} />
                </div>
                <div className="font-mono text-sm font-bold mt-2" style={{ color: chain.color }}>{def.label}</div>
                <div className="font-mono text-[11px] text-ghost-muted mt-1">
                  pays ×{c.scarcity.toFixed(2)} · {fmtUsd(c.poolUsdPerDay)}/day pool
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      <ModelAvailability />
      <ModelUpgrades />

      {/* Per-component capacity */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text">Capacity by component</h2>
          <div className="flex flex-wrap gap-4 font-mono text-[11px] text-ghost-muted">
            <span><span className="inline-block w-3 h-2 rounded-sm bg-ghost-cyan mr-1 align-middle" />in use</span>
            <span><span className="inline-block w-3 h-2 rounded-sm bg-ghost-cyan/40 mr-1 align-middle" />online &amp; free</span>
            <span><span className="inline-block w-3 h-2 rounded-sm bg-ghost-muted/25 mr-1 align-middle" />registered, offline</span>
            <span><span className="inline-block w-0.5 h-3 bg-ghost-text mr-1 align-middle" />needed</span>
          </div>
        </div>
        <div className="grid lg:grid-cols-2 gap-4">
          {m.components.map(c => {
            const def = COMPONENT_BY_ID[c.id];
            const chain = chainForComponent(c.id);
            const usedPct = c.online > 0 ? Math.round((c.inUse / c.online) * 100) : 0;
            return (
              <div key={c.id} className="bg-ghost-card border border-ghost-border rounded-xl p-5">
                <div className="flex items-start justify-between gap-3 mb-4">
                  <div className="min-w-0">
                    <div className="font-mono text-sm font-bold" style={{ color: chain.color }}>{def.label}</div>
                    <div className="font-mono text-[11px] text-ghost-muted mt-0.5 truncate">{def.desc}</div>
                  </div>
                  <Link href={`/explorer/${chain.id}`} className="shrink-0 font-mono text-[11px] text-ghost-muted hover:text-ghost-cyan">
                    {chain.name} chain →
                  </Link>
                </div>
                <CapacityBar total={c.total} online={c.online} inUse={c.inUse} needed={c.needed} unit={def.unit} color={chain.color} />
                <div className="flex flex-wrap items-center justify-between gap-2 mt-4 pt-3 border-t border-ghost-border font-mono text-[11px] text-ghost-muted">
                  <span>registered {fmtQty(c.total, def.unit)} · {usedPct}% of online in use</span>
                  <CoverageBadge coverage={c.coverage} />
                </div>
              </div>
            );
          })}

          {/* INPUT / OUTPUT flow */}
          <div className="bg-ghost-card border border-ghost-border rounded-xl p-5">
            <div className="flex items-start justify-between mb-4">
              <div>
                <div className="font-mono text-sm font-bold" style={{ color: CHAIN_BY_ID.input.color }}>Input ⇄ Output flow</div>
                <div className="font-mono text-[11px] text-ghost-muted mt-0.5">Requests in, results out (last 24h)</div>
              </div>
              <div className="flex gap-3 font-mono text-[11px]">
                <Link href="/explorer/input" className="text-ghost-muted hover:text-ghost-cyan">INPUT →</Link>
                <Link href="/explorer/output" className="text-ghost-muted hover:text-ghost-cyan">OUTPUT →</Link>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3 font-mono">
              <div>
                <div className="text-[11px] text-ghost-muted uppercase">Queued</div>
                <div className="text-lg font-bold" style={{ color: CHAIN_BY_ID.input.color }}>{m.jobs.pending}</div>
              </div>
              <div>
                <div className="text-[11px] text-ghost-muted uppercase">In flight</div>
                <div className="text-lg font-bold text-ghost-text">{m.jobs.processing}</div>
              </div>
              <div>
                <div className="text-[11px] text-ghost-muted uppercase">Delivered</div>
                <div className="text-lg font-bold" style={{ color: CHAIN_BY_ID.output.color }}>{m.jobs.completed24h}</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <p className="text-ghost-muted/70 font-mono text-[11px] leading-relaxed">
        &quot;Needed&quot; = job slots × hardware per slot, where job slots = max(2× the 24h average concurrency, current backlog, a
        minimum target). VRAM per slot follows the models users request. Capacity counts what providers chose to share,
        capped at the hardware their agent reports.
      </p>
    </div>
  );
}
