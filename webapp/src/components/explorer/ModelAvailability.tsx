'use client';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import type { NetworkModels } from '@/lib/model-availability';

const STATUS: Record<string, { label: string; cls: string; hint: string }> = {
  ready:       { label: 'ready',     cls: 'text-ghost-green border-ghost-green/40 bg-ghost-green/10', hint: 'loaded on a node that runs it smoothly' },
  available:   { label: 'can load',  cls: 'text-ghost-cyan border-ghost-cyan/40 bg-ghost-cyan/10',    hint: 'fits an online node; it pulls the model on demand' },
  cluster:     { label: 'pooled',    cls: 'text-[#ffb020] border-[#ffb020]/40 bg-[#ffb020]/10',       hint: 'only by pooling VRAM across nodes' },
  unavailable: { label: 'offline',   cls: 'text-ghost-muted border-ghost-border',                     hint: 'not enough hardware online' },
};

/** Which models the hardware online right now can run smoothly, and what "auto" picks. */
export function ModelAvailability() {
  const [data, setData] = useState<NetworkModels | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => apiFetch('/api/models').then(r => r.ok ? r.json() : null).then(d => { if (alive && d) setData(d); }).catch(() => {});
    load();
    const id = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  if (!data) return null;
  const models = [...data.models].sort((a, b) => b.quality - a.quality);

  return (
    <section className="bg-ghost-card border border-ghost-border rounded-xl p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3 mb-4">
        <div>
          <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text">Models available right now</h2>
          <p className="text-ghost-muted font-mono text-xs mt-1">
            Every model the {data.onlineNodes} online node{data.onlineNodes === 1 ? '' : 's'} can run smoothly (≥ 8 tokens/s) within what
            their operators share. Changes as nodes come and go.
          </p>
        </div>
        <div className="font-mono text-xs">
          <span className="text-ghost-muted">Auto → </span>
          <span className="text-ghost-green">{data.auto ?? 'none yet'}</span>
          <div className="text-[11px] text-ghost-muted mt-0.5 max-w-xs">{data.autoReason}</div>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full font-mono text-xs">
          <thead className="text-ghost-muted text-left">
            <tr className="border-b border-ghost-border">
              <th className="py-2 pr-3 font-normal">Model</th>
              <th className="py-2 px-3 font-normal">Status</th>
              <th className="py-2 px-3 font-normal text-right">Nodes ready / idle</th>
              <th className="py-2 px-3 font-normal text-right hidden sm:table-cell">Nodes that fit</th>
              <th className="py-2 px-3 font-normal text-right hidden md:table-cell">Needs</th>
              <th className="py-2 pl-3 font-normal text-right">Speed</th>
            </tr>
          </thead>
          <tbody>
            {models.map(m => {
              const st = STATUS[m.status];
              return (
                <tr key={m.id} className={`border-b border-ghost-border/50 ${m.id === data.auto ? 'bg-ghost-green/5' : ''}`}>
                  <td className="py-2 pr-3">
                    <div className="text-ghost-text">{m.label}{m.id === data.auto && <span className="text-ghost-green"> · auto</span>}</div>
                    <div className="text-[10px] text-ghost-muted">{m.id} · {m.tier}</div>
                  </td>
                  <td className="py-2 px-3">
                    <span className={`inline-block px-2 py-0.5 rounded border text-[11px] ${st.cls}`} title={st.hint}>{st.label}</span>
                  </td>
                  <td className="py-2 px-3 text-right text-ghost-text">{m.nodesReady} / {m.nodesIdle}</td>
                  <td className="py-2 px-3 text-right text-ghost-muted hidden sm:table-cell">{m.nodesFit}</td>
                  <td className="py-2 px-3 text-right text-ghost-muted hidden md:table-cell">{m.vramGb} GB VRAM</td>
                  <td className="py-2 pl-3 text-right text-ghost-text">{m.bestTokensPerSec ? `~${m.bestTokensPerSec} tok/s` : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-3 font-mono text-[11px] text-ghost-muted">
        No GPU of your own? In chat, pick <span className="text-ghost-text">This device</span> to run a small model locally, free and private.
      </p>
    </section>
  );
}
