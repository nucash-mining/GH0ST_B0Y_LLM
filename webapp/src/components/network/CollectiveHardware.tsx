'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/lib/api';
import type { HardwareSnapshot } from '@/lib/live-hardware';

const REFRESH_MS = 5_000;
type Key = keyof HardwareSnapshot['totals']['shared'];
const PARTS: { key: Key; label: string; unit: string }[] = [
  { key: 'vram', label: 'GPU memory', unit: 'GB' },
  { key: 'cpu', label: 'CPU', unit: 'threads' },
  { key: 'ram', label: 'RAM', unit: 'GB' },
  { key: 'storage', label: 'Storage', unit: 'GB' },
  { key: 'bandwidth', label: 'Upload', unit: 'Mbps' },
];
const n = (x: number) => x.toLocaleString(undefined, { maximumFractionDigits: 1 });

export function useHardware() {
  const [data, setData] = useState<HardwareSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.hidden) return;
      apiFetch('/api/hardware').then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then(d => { if (alive) { setData(d); setFailed(false); } }).catch(() => { if (alive) setFailed(true); });
    };
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => { alive = false; clearInterval(id); };
  }, []);
  return { data, failed };
}

function Bar({ free, total, label }: { free: number; total: number; label: string }) {
  const pct = total > 0 ? Math.min(100, free / total * 100) : 0;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={free} className="h-1.5 rounded-full bg-ghost-border overflow-hidden">
      <div className="h-full rounded-full bg-ghost-green transition-[width] duration-500" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** The EV-LLM is every computer sharing hardware through the GH0ST_B0Y Host app, shown as one machine. */
export function CollectiveHardware() {
  const { data, failed } = useHardware();
  if (!data) {
    return <div className="rounded-xl border border-ghost-border bg-ghost-card p-6 font-mono text-sm text-ghost-text/70">{failed ? 'Live hardware could not be loaded. Trying again.' : 'Loading live hardware…'}</div>;
  }
  const { totals, hosts, processes } = data;
  return (
    <section aria-label="Hosted hardware available now" className="rounded-xl border border-ghost-cyan/25 bg-ghost-card font-mono">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 pt-5">
        <h2 className="text-base font-bold text-ghost-cyan">EV-LLM collective: hardware available now</h2>
        <p className="text-xs text-ghost-text/70">
          {failed ? 'Connection lost, showing the last reading' : `${totals.online} of ${totals.hosts} computers online, ${totals.ready} ready for a chat`}
        </p>
      </div>
      <p className="px-5 pt-1 text-xs text-ghost-text/70">
        One model network made of the hardware people share with the <Link href="/contribute" className="text-ghost-cyan hover:underline">GH0ST_B0Y Host app</Link>.
        Each message goes to the computer expected to answer first, by its ping, speed, queue and energy use, so one chat can run on several.
      </p>

      <dl className="grid grid-cols-2 md:grid-cols-5 gap-x-6 gap-y-4 px-5 py-5">
        {PARTS.map(p => (
          <div key={p.key} className="space-y-1.5">
            <dt className="text-xs text-ghost-text/70">{p.label}</dt>
            <dd className="text-lg font-bold text-ghost-text">
              {n(totals.free[p.key])} <span className="text-xs font-normal text-ghost-text/70">of {n(totals.shared[p.key])} {p.unit} free</span>
            </dd>
            <Bar free={totals.free[p.key]} total={totals.shared[p.key]} label={`${p.label} free`} />
          </div>
        ))}
      </dl>

      <div className="overflow-x-auto border-t border-ghost-border">
        <table className="w-full min-w-[42rem] text-left text-xs">
          <thead className="text-ghost-text/70">
            <tr>{['Computer', 'State', 'GPU memory free', 'GPU load', 'CPU load', 'Ping', 'Models'].map(h => <th key={h} scope="col" className="px-5 py-2 font-normal">{h}</th>)}</tr>
          </thead>
          <tbody>
            {hosts.map(h => (
              <tr key={h.id} className={`border-t border-ghost-border/60 ${h.online ? 'text-ghost-text' : 'text-ghost-text/50'}`}>
                <td className="px-5 py-2.5"><div className="font-bold">{h.name}</div><div className="text-ghost-text/60">{h.gpu ?? h.cpu ?? 'Hardware not reported'}</div></td>
                <td className="px-5 py-2.5">{!h.online ? 'Offline' : h.answering ? `${h.answering} of ${h.slots} chats${h.waiting ? `, ${h.waiting} waiting` : ''}` : !h.sealed ? 'Needs an app update' : h.models.length ? 'Ready' : 'Being checked'}</td>
                <td className="px-5 py-2.5">{h.online ? `${n(h.free.vram)} of ${n(h.shared.vram)} GB` : '—'}</td>
                <td className="px-5 py-2.5">{h.live?.gpuUtil != null ? `${Math.round(h.live.gpuUtil)}%${h.live.tempC != null ? `, ${Math.round(h.live.tempC)}°C` : ''}` : '—'}</td>
                <td className="px-5 py-2.5">{h.live?.cpuPct != null ? `${Math.round(h.live.cpuPct)}%` : '—'}</td>
                <td className="px-5 py-2.5">{h.pingMs != null ? `${h.pingMs} ms` : '—'}</td>
                <td className="px-5 py-2.5">{h.models.map(m => (h.speeds[m] ? `${m} (${n(h.speeds[m])} tokens/s)` : m)).join(', ') || '—'}</td>
              </tr>
            ))}
            {!hosts.length && <tr><td colSpan={7} className="px-5 py-6 text-ghost-text/70">No computer shares hardware yet.</td></tr>}
          </tbody>
        </table>
      </div>

      {processes.length > 0 && (
        <details className="border-t border-ghost-border px-5 py-3 text-xs">
          <summary className="cursor-pointer text-ghost-text/80">Hardware used per process</summary>
          <div className="overflow-x-auto">
            <table className="mt-2 w-full min-w-[42rem] text-left">
              <thead className="text-ghost-text/70">
                <tr>{['Process', 'Computer', 'Model', 'Time', 'GPU memory', 'Of host', 'Of network', 'Energy'].map(h => <th key={h} scope="col" className="py-1.5 pr-4 font-normal">{h}</th>)}</tr>
              </thead>
              <tbody>
                {processes.map(p => (
                  <tr key={p.ref} className="border-t border-ghost-border/60 text-ghost-text">
                    <td className="py-1.5 pr-4">{p.ref}{p.status === 'running' && <span className="text-ghost-green"> running</span>}</td>
                    <td className="py-1.5 pr-4">{p.host}</td><td className="py-1.5 pr-4">{p.model}</td><td className="py-1.5 pr-4">{n(p.seconds)} s</td>
                    <td className="py-1.5 pr-4">{n(p.vramGb)} GB</td><td className="py-1.5 pr-4">{p.ofHostPct != null ? `${p.ofHostPct}%` : '—'}</td>
                    <td className="py-1.5 pr-4">{p.ofNetworkPct != null ? `${p.ofNetworkPct}%` : '—'}</td>
                    <td className="py-1.5 pr-4">{p.usage?.energyWh != null ? `${p.usage.energyWh.toFixed(3)} Wh` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}
