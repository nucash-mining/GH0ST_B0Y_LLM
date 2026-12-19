'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  explorer, fmtBytes, fmtInterval, shortHash, timeAgo, MERGE_MODE_LABEL,
  type BlockSummary, type ChainStats, type MergeMode,
} from '@/lib/explorer';
import { CHAINS, CHAIN_BY_ID, type ChainId } from '@/lib/chains';
import { COMPONENT_BY_ID, fmtQty, fmtUsd, type MarketSnapshot } from '@/lib/hardware-pricing';
import { Bars, CapacityBar, CoverageBadge, ShareList, Stat } from './Viz';

export function ChainView({ chain }: { chain: ChainId }) {
  const meta = CHAIN_BY_ID[chain];
  const [stats, setStats] = useState<ChainStats | null>(null);
  const [market, setMarket] = useState<MarketSnapshot | null>(null);
  const [blocks, setBlocks] = useState<BlockSummary[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    Promise.all([explorer.stats(chain), explorer.blocks(chain)])
      .then(([s, b]) => {
        setStats(s);
        setBlocks(b.blocks);
        setNextBefore(b.next_before);
        setError('');
      })
      .catch(e => setError(e.message));
    explorer.market().then(setMarket).catch(() => {});
  }, [chain]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 20_000);
    return () => clearInterval(id);
  }, [refresh]);

  async function loadMore() {
    if (nextBefore == null) return;
    setLoadingMore(true);
    try {
      const b = await explorer.blocks(chain, nextBefore);
      setBlocks(prev => [...prev, ...b.blocks.filter(x => !prev.some(p => p.index === x.index))]);
      setNextBefore(b.next_before);
    } finally {
      setLoadingMore(false);
    }
  }

  const comp = meta.component ? market?.components.find(c => c.id === meta.component) : null;
  const compDef = meta.component ? COMPONENT_BY_ID[meta.component] : null;

  return (
    <div className="max-w-6xl mx-auto px-4 py-10 space-y-8">
      {/* chain switcher */}
      <nav className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
        <Link href="/explorer" className="shrink-0 font-mono text-xs px-3 py-1.5 rounded-lg border border-ghost-border text-ghost-muted hover:text-ghost-text">All chains</Link>
        {CHAINS.map(c => (
          <Link key={c.id} href={`/explorer/${c.id}`}
            className="shrink-0 font-mono text-xs px-3 py-1.5 rounded-lg border transition-colors"
            style={c.id === chain
              ? { borderColor: c.color, color: c.color, backgroundColor: `${c.color}14` }
              : { borderColor: '#1e1e32', color: '#4a4a6a' }}>
            {c.name}
          </Link>
        ))}
      </nav>

      <header className="space-y-2">
        <div className="font-mono text-xs tracking-widest uppercase" style={{ color: meta.color }}>
          {meta.name} chain · {stats?.identity.symbol ?? meta.symbol}
        </div>
        <h1 className="text-3xl font-mono font-bold text-ghost-text">{stats?.identity.purpose ?? meta.tagline}</h1>
        {stats && (
          <div className="flex flex-wrap gap-2 pt-1">
            <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-ghost-cyan/50 text-ghost-cyan"
              title="This chain's blocks are secured by WATTx proof of work">
              ⛓ merge-mined with WATTx · {meta.wattxAlgo}
              {stats.auxpow?.mode === 'enforce' && ' · enforced'}
            </span>
            {stats.proof_type && (
              <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-ghost-border text-ghost-text">
                {stats.proof_type.replace(/_/g, ' ')}
              </span>
            )}
            {stats.actions_allowed.map(a => (
              <span key={a} className="font-mono text-[11px] px-2 py-0.5 rounded border"
                style={{ borderColor: `${meta.color}55`, color: meta.color }}>{a}</span>
            ))}
          </div>
        )}
      </header>

      {error && <p className="text-ghost-red font-mono text-xs">{error}</p>}

      {/* chain stats */}
      <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <Stat label="Height" value={stats ? stats.height.toLocaleString() : '—'} sub={stats ? `last ${timeAgo(stats.last_block_at)}` : undefined} color={meta.color} />
        <Stat label="Data blocks" value={stats ? stats.data_blocks.toLocaleString() : '—'} sub="excl. genesis + fork" />
        <Stat label="Avg interval" value={stats ? fmtInterval(stats.avg_block_interval_s) : '—'} />
        <Stat label="Nodes" value={stats ? stats.unique_nodes : '—'} sub="distinct block producers" />
        <Stat label="Total stake" value={stats ? stats.total_stake.toFixed(2) : '—'} sub="age-weighted" />
        <Stat label="Data recorded" value={stats ? fmtBytes(stats.total_size_bytes) : '—'} />
      </section>

      <section className="grid lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-ghost-card border border-ghost-border rounded-xl p-5">
          <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted mb-4">Blocks per day (14d)</h2>
          {stats
            ? <Bars color={meta.color} data={stats.blocks_per_day.map(d => ({ label: d.date.slice(5), value: d.blocks }))} />
            : <div className="h-24" />}
        </div>

        {/* hardware / flow panel, specific to this chain */}
        <div className="bg-ghost-card border border-ghost-border rounded-xl p-5">
          {comp && compDef ? (
            <>
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted">{compDef.label} capacity</h2>
                <CoverageBadge coverage={comp.coverage} />
              </div>
              <CapacityBar total={comp.total} online={comp.online} inUse={comp.inUse} needed={comp.needed} unit={compDef.unit} color={meta.color} />
              <div className="mt-4 pt-3 border-t border-ghost-border font-mono text-[11px] text-ghost-muted space-y-1">
                <div>registered {fmtQty(comp.total, compDef.unit)}</div>
                <div>pays ×{comp.scarcity.toFixed(2)} · {fmtUsd(comp.poolUsdPerDay)}/day to providers</div>
                <Link href="/contribute" className="inline-block mt-1" style={{ color: meta.color }}>Share {compDef.label} →</Link>
              </div>
            </>
          ) : market && meta.flow ? (
            <>
              <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted mb-4">
                {meta.flow === 'in' ? 'Requests in' : 'Results out'} (24h)
              </h2>
              <div className="space-y-3 font-mono">
                {meta.flow === 'in' ? (
                  <>
                    <FlowRow label="Queued now" value={market.jobs.pending} color={meta.color} />
                    <FlowRow label="Being served" value={market.jobs.processing} />
                    <FlowRow label="Tokens consumed" value={market.tokensUsed24h} />
                  </>
                ) : (
                  <>
                    <FlowRow label="Results delivered" value={market.jobs.completed24h} color={meta.color} />
                    <FlowRow label="Avg concurrency" value={market.jobs.avgConcurrent.toFixed(2)} />
                    <FlowRow label="Paid to providers" value={fmtUsd(market.poolUsdPerDay)} />
                  </>
                )}
              </div>
            </>
          ) : (
            <p className="text-ghost-muted font-mono text-xs">Network data loading…</p>
          )}
        </div>
      </section>

      <section className="bg-ghost-card border border-ghost-border rounded-xl p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
          <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted">Merged mining with WATTx</h2>
          <span className="font-mono text-[11px] text-ghost-muted">
            {stats?.auxpow
              ? <>WATTx {meta.wattxAlgo} work secures this chain{stats.auxpow.mode === 'enforce' ? ' (the only way blocks are made)' : ''}</>
              : 'not enabled on this node'}
          </span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <Stat label="Parent algo" value={meta.wattxAlgo} color={meta.color} />
          <Stat label="Merge-mined" value={stats?.merge_mined_blocks?.toLocaleString() ?? '—'} sub="blocks" />
          <Stat label="Difficulty" value={stats?.auxpow ? stats.auxpow.difficulty.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '—'} sub="vs. easiest target" />
          <Stat label="Queued" value={stats?.auxpow ? stats.auxpow.mempool.toLocaleString() : '—'} sub="records awaiting a block" />
          <div className="bg-ghost-card border border-ghost-border rounded-xl p-4 min-w-0">
            <div className="text-ghost-muted font-mono text-[11px] uppercase tracking-widest">Proof type</div>
            <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
              {(['native', 'wattx-chain', 'attested'] as MergeMode[]).map(m => (
                <li key={m} className="flex justify-between gap-2" title={MERGE_MODE_LABEL[m]}>
                  <span className="text-ghost-muted truncate">{m}</span>
                  <span className="text-ghost-text">{stats?.merge_mined_by_mode?.[m] ?? 0}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="grid md:grid-cols-3 gap-4">
        <Panel title="Actions">
          <ShareList color={meta.color} items={(stats?.actions ?? []).map(a => ({ label: a.action, value: a.blocks }))} />
        </Panel>
        <Panel title="X25X algorithms">
          <ShareList color={meta.color} items={(stats?.algorithms ?? []).map(a => ({ label: a.algorithm, value: a.uses }))} />
        </Panel>
        <Panel title="Top producers">
          <ShareList color={meta.color} items={(stats?.top_nodes ?? []).map(n => ({ label: shortHash(n.node_id, 8), value: n.blocks }))} />
        </Panel>
      </section>

      {/* blocks table */}
      <section className="bg-ghost-card border border-ghost-border rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-ghost-border flex items-center justify-between">
          <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted">Latest blocks</h2>
          <span className="font-mono text-[11px] text-ghost-muted">auto-refresh 20s</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full font-mono text-xs">
            <thead className="text-ghost-muted text-left">
              <tr className="border-b border-ghost-border">
                <th className="px-5 py-2 font-normal">Block</th>
                <th className="px-3 py-2 font-normal">Hash</th>
                <th className="px-3 py-2 font-normal">Action</th>
                <th className="px-3 py-2 font-normal hidden md:table-cell">Node</th>
                <th className="px-3 py-2 font-normal hidden sm:table-cell">Size</th>
                <th className="px-5 py-2 font-normal text-right">Age</th>
              </tr>
            </thead>
            <tbody>
              {blocks.map(b => (
                <tr key={b.index} className="border-b border-ghost-border/50 hover:bg-ghost-darker">
                  <td className="px-5 py-2">
                    <Link href={`/explorer/${chain}/block?id=${b.index}`} style={{ color: meta.color }} className="hover:underline">
                      #{b.index}
                    </Link>
                  </td>
                  <td className="px-3 py-2 text-ghost-text">
                    <Link href={`/explorer/${chain}/block?id=${b.hash}`} className="hover:underline">{shortHash(b.hash, 8)}</Link>
                  </td>
                  <td className="px-3 py-2 text-ghost-text">
                    {b.merge_mined ? (
                      <span title={`WATTx parent ${b.merge_mined.parent_block_hash} · ${MERGE_MODE_LABEL[b.merge_mined.mode]}`}>
                        <span className="text-ghost-cyan">⛓ WATTx</span>{' '}
                        <span className="text-ghost-muted">{b.tx_count ?? 0} tx · {b.merge_mined.mode}</span>
                      </span>
                    ) : b.action}
                  </td>
                  <td className="px-3 py-2 text-ghost-muted hidden md:table-cell">{shortHash(b.node_id, 6)}</td>
                  <td className="px-3 py-2 text-ghost-muted hidden sm:table-cell">{fmtBytes(b.size_bytes)}</td>
                  <td className="px-5 py-2 text-ghost-muted text-right whitespace-nowrap">{timeAgo(b.timestamp)}</td>
                </tr>
              ))}
              {!blocks.length && (
                <tr><td colSpan={6} className="px-5 py-6 text-center text-ghost-muted">{error ? 'Chain node unreachable' : 'Loading…'}</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {nextBefore != null && (
          <div className="px-5 py-3 border-t border-ghost-border">
            <button onClick={loadMore} disabled={loadingMore} className="font-mono text-xs text-ghost-muted hover:text-ghost-text disabled:opacity-50">
              {loadingMore ? 'Loading…' : 'Older blocks ↓'}
            </button>
          </div>
        )}
      </section>

      {stats && (
        <p className="font-mono text-[11px] text-ghost-muted break-all">
          genesis {stats.genesis_hash} · fork{' '}
          <Link href={`/explorer/${chain}/block?id=1`} className="hover:text-ghost-text">{stats.fork_hash}</Link>
        </p>
      )}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-ghost-card border border-ghost-border rounded-xl p-5">
      <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted mb-4">{title}</h2>
      {children}
    </div>
  );
}

function FlowRow({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[11px] text-ghost-muted uppercase">{label}</span>
      <span className="text-lg font-bold" style={{ color: color ?? '#c8c8e0' }}>
        {typeof value === 'number' ? value.toLocaleString() : value}
      </span>
    </div>
  );
}
