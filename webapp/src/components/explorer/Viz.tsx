'use client';
import { fmtQty } from '@/lib/hardware-pricing';

/** Small stat tile. */
export function Stat({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) {
  return (
    <div className="bg-ghost-card border border-ghost-border rounded-xl p-4 min-w-0">
      <div className="text-ghost-muted font-mono text-[11px] uppercase tracking-widest">{label}</div>
      <div className="font-mono text-xl font-bold mt-1 truncate" style={{ color: color ?? '#c8c8e0' }}>{value}</div>
      {sub && <div className="text-ghost-muted font-mono text-xs mt-1 truncate">{sub}</div>}
    </div>
  );
}

/**
 * Capacity bar: in-use and remaining (= online) against total registered,
 * with a marker for how much the network needs.
 */
export function CapacityBar({
  total, online, inUse, needed, unit, color,
}: { total: number; online: number; inUse: number; needed: number; unit: string; color: string }) {
  const scale = Math.max(total, needed, 1);
  const pct = (v: number) => `${Math.min(100, (v / scale) * 100)}%`;
  const remaining = Math.max(0, online - inUse);
  return (
    <div className="space-y-2">
      <div className="relative h-3 rounded-full bg-ghost-darker border border-ghost-border overflow-hidden">
        {/* registered but offline */}
        <div className="absolute inset-y-0 left-0 bg-ghost-muted/25" style={{ width: pct(total) }} />
        {/* online */}
        <div className="absolute inset-y-0 left-0 opacity-40" style={{ width: pct(online), backgroundColor: color }} />
        {/* in use */}
        <div className="absolute inset-y-0 left-0" style={{ width: pct(inUse), backgroundColor: color }} />
        {/* needed marker */}
        {needed > 0 && (
          <div className="absolute inset-y-[-2px] w-0.5 bg-ghost-text" style={{ left: `calc(${pct(needed)} - 1px)` }} title={`Needed: ${fmtQty(needed, unit)}`} />
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-1 font-mono text-[11px]">
        <span className="text-ghost-muted">in use <span style={{ color }}>{fmtQty(inUse, unit)}</span></span>
        <span className="text-ghost-muted">free <span className="text-ghost-text">{fmtQty(remaining, unit)}</span></span>
        <span className="text-ghost-muted">online <span className="text-ghost-text">{fmtQty(online, unit)}</span></span>
        <span className="text-ghost-muted">needed <span className="text-ghost-text">{fmtQty(needed, unit)}</span></span>
      </div>
    </div>
  );
}

/** Coverage badge: online capacity vs what's needed. */
export function CoverageBadge({ coverage }: { coverage: number }) {
  const pct = Math.round(coverage * 100);
  const [label, cls] =
    coverage < 0.5 ? ['critical', 'text-ghost-red border-ghost-red/40 bg-ghost-red/10']
    : coverage < 1 ? ['short', 'text-[#ffb020] border-[#ffb020]/40 bg-[#ffb020]/10']
    : ['covered', 'text-ghost-green border-ghost-green/40 bg-ghost-green/10'];
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border font-mono text-[11px] ${cls}`}>
      {label} · {pct}%
    </span>
  );
}

/** Vertical bar series (e.g. blocks per day). */
export function Bars({ data, color, height = 96 }: { data: { label: string; value: number }[]; color: string; height?: number }) {
  const max = Math.max(1, ...data.map(d => d.value));
  return (
    <div>
      <div className="flex items-end gap-1" style={{ height }}>
        {data.map(d => (
          <div key={d.label} className="flex-1 min-w-0 group relative h-full flex items-end">
            <div
              className="w-full rounded-t-sm transition-opacity group-hover:opacity-100 opacity-80"
              style={{ height: `${(d.value / max) * 100}%`, minHeight: d.value > 0 ? 2 : 0, backgroundColor: color }}
            />
            <div className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1 hidden group-hover:block whitespace-nowrap bg-ghost-darker border border-ghost-border rounded px-2 py-1 font-mono text-[10px] text-ghost-text z-10">
              {d.label}: {d.value.toLocaleString()}
            </div>
          </div>
        ))}
      </div>
      <div className="flex justify-between font-mono text-[10px] text-ghost-muted mt-1">
        <span>{data[0]?.label}</span>
        <span>{data[data.length - 1]?.label}</span>
      </div>
    </div>
  );
}

/** Horizontal share list (e.g. actions, algorithms). */
export function ShareList({ items, color, empty = 'No data yet' }: { items: { label: string; value: number }[]; color: string; empty?: string }) {
  if (!items.length) return <p className="text-ghost-muted font-mono text-xs">{empty}</p>;
  const total = items.reduce((a, b) => a + b.value, 0) || 1;
  return (
    <div className="space-y-2">
      {items.map(i => (
        <div key={i.label}>
          <div className="flex justify-between font-mono text-xs">
            <span className="text-ghost-text truncate">{i.label}</span>
            <span className="text-ghost-muted shrink-0 ml-2">{i.value.toLocaleString()} · {Math.round((i.value / total) * 100)}%</span>
          </div>
          <div className="h-1.5 rounded-full bg-ghost-darker mt-1 overflow-hidden">
            <div className="h-full rounded-full" style={{ width: `${(i.value / total) * 100}%`, backgroundColor: color }} />
          </div>
        </div>
      ))}
    </div>
  );
}
