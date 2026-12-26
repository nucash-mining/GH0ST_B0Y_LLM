'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { explorer } from '@/lib/explorer';
import {
  COMPONENTS, estimateEarnings, fmtQty, fmtUsd,
  type Allocation, type ComponentId, type MarketSnapshot,
} from '@/lib/hardware-pricing';
import { chainForComponent } from '@/lib/chains';
import { CoverageBadge } from '@/components/explorer/Viz';
import { fitsFor } from '@/lib/model-ladder';

export type Specs = { vramGb: string; cpuThreads: string; ramGb: string; storageGb: string; uploadMbps: string };

const SPEC_FIELDS: { key: keyof Specs; component: ComponentId; label: string; placeholder: string }[] = [
  { key: 'vramGb', component: 'vram', label: 'GPU VRAM (GB)', placeholder: '24' },
  { key: 'cpuThreads', component: 'cpu', label: 'CPU threads', placeholder: '16' },
  { key: 'ramGb', component: 'ram', label: 'RAM (GB)', placeholder: '32' },
  { key: 'storageGb', component: 'storage', label: 'Free storage (GB)', placeholder: '1000' },
  { key: 'uploadMbps', component: 'bandwidth', label: 'Upload (Mbps)', placeholder: '100' },
];

const GROWTH = [1, 2, 5, 10, 25];

export function AllocationBuilder({
  specs, setSpecs, allocation, setAllocation, hoursPerDay, setHoursPerDay,
}: {
  specs: Specs;
  setSpecs: (s: Specs) => void;
  allocation: Allocation;
  setAllocation: (a: Allocation) => void;
  hoursPerDay: number;
  setHoursPerDay: (h: number) => void;
}) {
  const [market, setMarket] = useState<MarketSnapshot | null>(null);
  const [marketErr, setMarketErr] = useState('');
  const [kwh, setKwh] = useState('0.15');
  const [growth, setGrowth] = useState(1);
  const [customPool, setCustomPool] = useState('');

  useEffect(() => {
    explorer.market().then(setMarket).catch(e => setMarketErr(e.message));
  }, []);

  const caps = useMemo(() => {
    const c = {} as Record<ComponentId, number>;
    for (const f of SPEC_FIELDS) {
      const def = COMPONENTS.find(d => d.id === f.component)!;
      const v = Number(specs[f.key]);
      c[f.component] = Number.isFinite(v) && v > 0 ? v : def.maxDefault;
    }
    return c;
  }, [specs]);

  // Keep allocations within the hardware entered.
  useEffect(() => {
    let changed = false;
    const next = { ...allocation };
    for (const c of COMPONENTS) {
      if (next[c.id] > caps[c.id]) { next[c.id] = caps[c.id]; changed = true; }
    }
    if (changed) setAllocation(next);
  }, [caps, allocation, setAllocation]);

  const pool = market
    ? (customPool.trim() !== '' && Number(customPool) >= 0 ? Number(customPool) : market.poolUsdPerDay * growth)
    : 0;
  const est = market
    ? estimateEarnings({ allocation, hoursPerDay, market, poolUsdPerDay: pool, kwhPrice: Number(kwh) || 0 })
    : null;

  function setPct(id: ComponentId, pct: number) {
    const def = COMPONENTS.find(d => d.id === id)!;
    const v = Math.round((caps[id] * pct) / 100 / def.step) * def.step;
    setAllocation({ ...allocation, [id]: Math.min(caps[id], v) });
  }

  return (
    <div className="grid lg:grid-cols-5 gap-5">
      {/* left: hardware + allocation */}
      <div className="lg:col-span-3 space-y-5">
        <div className="bg-ghost-card border border-ghost-border rounded-xl p-5">
          <h3 className="font-mono text-xs tracking-widest uppercase text-ghost-cyan mb-3">1 · Your hardware</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {SPEC_FIELDS.map(f => (
              <label key={f.key} className="block">
                <span className="text-ghost-muted font-mono text-[11px]">{f.label}</span>
                <input type="number" min={0} inputMode="numeric" value={specs[f.key]} placeholder={f.placeholder}
                  onChange={e => setSpecs({ ...specs, [f.key]: e.target.value })}
                  className="mt-1 w-full bg-ghost-darker border border-ghost-border rounded-lg px-3 py-2 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none" />
              </label>
            ))}
          </div>
          <p className="font-mono text-[11px] text-ghost-muted mt-3">
            The hourly share is paid for hardware your computer proves by passing model checks. Entering bigger numbers here doesn&apos;t raise it.
          </p>
        </div>

        <div className="bg-ghost-card border border-ghost-border rounded-xl p-5">
          <h3 className="font-mono text-xs tracking-widest uppercase text-ghost-green mb-4">2 · How much to share</h3>
          <div className="space-y-5">
            {COMPONENTS.map(def => {
              const chain = chainForComponent(def.id);
              const m = market?.components.find(c => c.id === def.id);
              const ce = est?.components.find(c => c.id === def.id);
              const pct = caps[def.id] > 0 ? Math.round((allocation[def.id] / caps[def.id]) * 100) : 0;
              return (
                <div key={def.id}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: chain.color }} />
                      <span className="font-mono text-sm text-ghost-text">{def.label}</span>
                      <span className="font-mono text-[10px] text-ghost-muted">{chain.name} chain</span>
                      {m && <CoverageBadge coverage={m.coverage} />}
                    </div>
                    <span className="font-mono text-xs" style={{ color: chain.color }}>
                      {fmtQty(allocation[def.id], def.unit)} <span className="text-ghost-muted">/ {fmtQty(caps[def.id], def.unit)}</span>
                    </span>
                  </div>
                  <input type="range" min={0} max={100} step={1} value={pct} onChange={e => setPct(def.id, Number(e.target.value))}
                    className="w-full mt-2" style={{ accentColor: chain.color }} aria-label={`${def.label} share`} />
                  <div className="flex justify-between font-mono text-[10px] text-ghost-muted">
                    <span>{def.desc}</span>
                    {ce && ce.usdPerDay > 0 && <span className="shrink-0 ml-2 text-ghost-text">{fmtUsd(ce.usdPerDay * 30)}/mo</span>}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-6 pt-4 border-t border-ghost-border">
            <div className="font-mono text-[11px] text-ghost-muted mb-2">Models this share can serve smoothly</div>
            <div className="flex flex-wrap gap-1.5">
              {(() => {
                const fits = fitsFor({ vramGb: allocation.vram, ramGb: allocation.ram, threads: allocation.cpu });
                if (!fits.length) return <span className="font-mono text-[11px] text-ghost-red">none yet: share some VRAM, or RAM + CPU threads</span>;
                return fits.map((f, i) => (
                  <span key={f.model.id} title={`~${Math.round(f.tokensPerSec)} tok/s on ${f.onGpu ? 'GPU' : 'CPU'}`}
                    className={`font-mono text-[11px] px-2 py-0.5 rounded border ${i === 0 ? 'border-ghost-green/50 text-ghost-green' : 'border-ghost-border text-ghost-muted'}`}>
                    {f.model.label}{i === 0 && ' · best'}
                  </span>
                ));
              })()}
            </div>
            <p className="font-mono text-[10px] text-ghost-muted mt-1.5">Your agent pulls the best one plus a smaller fallback automatically.</p>
          </div>

          <div className="mt-6 pt-4 border-t border-ghost-border">
            <div className="flex items-center justify-between font-mono text-sm">
              <span className="text-ghost-text">Online per day</span>
              <span className="text-ghost-cyan">{hoursPerDay} h</span>
            </div>
            <input type="range" min={1} max={24} value={hoursPerDay} onChange={e => setHoursPerDay(Number(e.target.value))}
              className="w-full mt-2 accent-[#00f5ff]" aria-label="Hours online per day" />
            <div className="flex gap-2 mt-2">
              {[[4, 'evenings'], [12, 'half day'], [24, 'always on']].map(([h, l]) => (
                <button key={h} type="button" onClick={() => setHoursPerDay(h as number)}
                  className={`font-mono text-[11px] px-2 py-1 rounded border ${hoursPerDay === h ? 'border-ghost-cyan text-ghost-cyan' : 'border-ghost-border text-ghost-muted hover:text-ghost-text'}`}>
                  {l}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* right: calculator */}
      <div className="lg:col-span-2">
        <div className="bg-ghost-card border border-ghost-green/30 rounded-xl p-5 lg:sticky lg:top-20 space-y-4">
          <h3 className="font-mono text-xs tracking-widest uppercase text-ghost-green">Payment calculator</h3>

          {!market ? (
            <p className="font-mono text-xs text-ghost-muted">{marketErr ? `Network data unavailable: ${marketErr}` : 'Reading network demand…'}</p>
          ) : (
            <>
              <div>
                <div className="font-mono text-[11px] text-ghost-muted uppercase">Estimated net / month</div>
                <div className={`font-mono text-3xl font-bold ${est!.netPerMonth >= 0 ? 'text-ghost-green' : 'text-ghost-red'}`}>
                  {fmtUsd(est!.netPerMonth)}
                </div>
                <div className="font-mono text-[11px] text-ghost-muted mt-1">
                  {fmtUsd(est!.grossPerDay)}/day gross − {fmtUsd(est!.powerCostPerDay)}/day power
                </div>
              </div>

              <div className="space-y-1.5">
                {est!.components.filter(c => allocation[c.id] > 0).map(c => {
                  const def = COMPONENTS.find(d => d.id === c.id)!;
                  return (
                    <div key={c.id} className="flex justify-between font-mono text-[11px]">
                      <span className="text-ghost-muted">{def.label} <span className="text-ghost-muted/70">({c.sharePct.toFixed(1)}% of online)</span></span>
                      <span className="text-ghost-text">{fmtUsd(c.usdPerDay * 30)}/mo</span>
                    </div>
                  );
                })}
                {COMPONENTS.every(c => allocation[c.id] === 0) && (
                  <p className="font-mono text-[11px] text-ghost-muted">Move a slider to start.</p>
                )}
              </div>

              <div className="pt-3 border-t border-ghost-border space-y-3">
                <div>
                  <div className="flex justify-between font-mono text-[11px]">
                    <span className="text-ghost-muted">Network demand</span>
                    <span className="text-ghost-text">{customPool ? 'custom' : `${growth}× today`}</span>
                  </div>
                  <div className="flex gap-1.5 mt-1.5">
                    {GROWTH.map(g => (
                      <button key={g} type="button" onClick={() => { setGrowth(g); setCustomPool(''); }}
                        className={`flex-1 font-mono text-[11px] py-1 rounded border ${!customPool && growth === g ? 'border-ghost-green text-ghost-green' : 'border-ghost-border text-ghost-muted hover:text-ghost-text'}`}>
                        {g}×
                      </button>
                    ))}
                  </div>
                </div>
                <label className="block">
                  <span className="font-mono text-[11px] text-ghost-muted">or provider pool, USD/day</span>
                  <input type="number" min={0} step="0.01" value={customPool} onChange={e => setCustomPool(e.target.value)}
                    placeholder={market.poolUsdPerDay.toFixed(2)}
                    className="mt-1 w-full bg-ghost-darker border border-ghost-border rounded px-2 py-1.5 text-xs font-mono text-ghost-text outline-none focus:border-ghost-green" />
                </label>
                <label className="block">
                  <span className="font-mono text-[11px] text-ghost-muted">Electricity, USD/kWh</span>
                  <input type="number" min={0} step="0.01" value={kwh} onChange={e => setKwh(e.target.value)}
                    className="mt-1 w-full bg-ghost-darker border border-ghost-border rounded px-2 py-1.5 text-xs font-mono text-ghost-text outline-none focus:border-ghost-green" />
                </label>
              </div>

              <div className="pt-3 border-t border-ghost-border font-mono text-[11px] text-ghost-muted space-y-1">
                <div>Today: {fmtUsd(market.poolUsdPerDay)}/day paid to {market.nodes.online} online node{market.nodes.online === 1 ? '' : 's'}</div>
                <div>Most needed: {market.mostNeeded.slice(0, 2).map(id => COMPONENTS.find(c => c.id === id)!.label).join(', ')}</div>
                <Link href="/stats" className="text-ghost-cyan hover:underline">Full network stats →</Link>
              </div>

              <p className="font-mono text-[10px] text-ghost-muted/80 leading-relaxed">
                Estimate only. You&apos;re paid per job served (your share of each request&apos;s price), so real earnings follow
                actual demand, your uptime and how fast your node is. Scarce components get a larger slice of the pool.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
