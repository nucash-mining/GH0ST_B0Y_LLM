'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { parseAbi } from 'viem';
import { apiFetch } from '@/lib/api';
import type { ModelUpgrade } from '@/lib/model-upgrades';

const OWNER_ABI = parseAbi([
  'function owner() view returns (address)',
  'function setModel(uint32 modelId, string name, bool active)',
]);

type Resp = { contract: `0x${string}` | null; chainId: number; minHours: number; models: ModelUpgrade[] };

const STEP: Record<ModelUpgrade['status'], { label: string; cls: string; hint: (m: ModelUpgrade, minHours: number) => string }> = {
  listed: { label: '$5 plan', cls: 'text-ghost-green border-ghost-green/40 bg-ghost-green/10', hint: () => 'Has a monthly plan' },
  eligible: { label: 'ready for a plan', cls: 'text-ghost-cyan border-ghost-cyan/40 bg-ghost-cyan/10', hint: (_m, h) => `Verified hosts ran it ${h}+ hours this week` },
  growing: { label: 'serving', cls: 'text-ghost-purple border-ghost-purple/40 bg-ghost-purple/10', hint: (m, h) => `In chat; ${m.verifiedHours7d} of ${h} verified host-hours this week for a plan` },
  'needs-reference': { label: 'needs a reference', cls: 'text-[#ffb020] border-[#ffb020]/40 bg-[#ffb020]/10', hint: m => `${m.hostsFit} host${m.hostsFit === 1 ? '' : 's'} can run it, but the network can't verify it yet` },
  'needs-hosts': {
    label: 'needs hosts', cls: 'text-ghost-muted border-ghost-border',
    hint: m => !m.verifiable ? `Needs hosts with ${m.vramGb} GB of GPU memory, and a machine to verify it`
      : m.hostsFit > 0 ? `Can be verified; ${m.hostsFit} host${m.hostsFit === 1 ? '' : 's'} could run it, none serve it yet`
      : `Can be verified; needs hosts with ${m.vramGb} GB of GPU memory`,
  },
};

/** How close the network is to offering each bigger model, and (for the contract owner) listing it for $5 plans. */
export function ModelUpgrades() {
  const [data, setData] = useState<Resp | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const { address } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const client = usePublicClient({ chainId: 137 });

  const load = useCallback(() => apiFetch('/api/model-subs/upgrades').then(r => r.ok ? r.json() : null).then(d => d && setData(d)).catch(() => {}), []);
  useEffect(() => { load(); const id = setInterval(load, 60_000); return () => clearInterval(id); }, [load]);
  useEffect(() => {
    if (!data?.contract || !client) return;
    client.readContract({ address: data.contract, abi: OWNER_ABI, functionName: 'owner' }).then(o => setOwner(o.toLowerCase())).catch(() => {});
  }, [data?.contract, client]);

  const isOwner = !!address && !!owner && address.toLowerCase() === owner;

  async function list(m: ModelUpgrade) {
    if (!data?.contract || !client || m.planId == null) return;
    setBusy(m.model); setMsg(null);
    try {
      await switchChainAsync({ chainId: 137 });
      const hash = await writeContractAsync({ address: data.contract, abi: OWNER_ABI, functionName: 'setModel', args: [m.planId, m.model, true], chainId: 137 });
      setMsg({ ok: true, text: `Listing ${m.model} as plan ${m.planId}…` });
      const rc = await client.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error(`Transaction failed: ${hash}`);
      setMsg({ ok: true, text: `${m.model} now has a $5 plan (id ${m.planId}). The oracle picks it up within 10 minutes.` });
      setTimeout(load, 5000);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message.split('\n')[0] : 'Failed' });
    } finally { setBusy(''); }
  }

  if (!data) return null;
  const models = [...data.models].sort((a, b) => b.quality - a.quality || b.vramGb - a.vramGb);

  return (
    <section className="bg-ghost-card border border-ghost-border rounded-xl p-6">
      <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text">Bigger models</h2>
      <p className="text-ghost-muted font-mono text-xs mt-1 mb-4 max-w-3xl">
        The network moves up as stronger hardware joins. A model is offered once hosts can run it and the network can verify
        them; &quot;auto&quot; switches to it when at least two verified hosts are free; after {data.minHours} hours of verified
        hosting in a week it is ready for a $5 plan. <Link href="/docs/hosting#bigger" className="text-ghost-cyan hover:underline">How this works</Link>
      </p>
      {msg && <div className={`mb-3 p-2 rounded border font-mono text-xs break-all ${msg.ok ? 'border-ghost-green/40 text-ghost-green' : 'border-ghost-red/40 text-ghost-red'}`}>{msg.text}</div>}
      <div className="overflow-x-auto">
        <table className="w-full font-mono text-xs">
          <thead className="text-ghost-muted text-left">
            <tr className="border-b border-ghost-border">
              <th className="py-2 pr-3 font-normal">Model</th>
              <th className="py-2 px-3 font-normal text-right">GPU memory</th>
              <th className="py-2 px-3 font-normal text-right">Hosts able / serving</th>
              <th className="py-2 px-3 font-normal">Step</th>
              <th className="py-2 pl-3 font-normal" />
            </tr>
          </thead>
          <tbody>
            {models.map(m => {
              const st = STEP[m.status];
              return (
                <tr key={m.model} className="border-b border-ghost-border/50 last:border-0 align-top">
                  <td className="py-2 pr-3 text-ghost-text">{m.model}</td>
                  <td className="py-2 px-3 text-right text-ghost-muted">{m.vramGb} GB</td>
                  <td className="py-2 px-3 text-right text-ghost-muted">{m.hostsFit} / {m.hostsReady}</td>
                  <td className="py-2 px-3">
                    <span className={`inline-block px-2 py-0.5 rounded border ${st.cls}`}>{st.label}</span>
                    <div className="text-[11px] text-ghost-muted mt-1">{st.hint(m, data.minHours)}</div>
                  </td>
                  <td className="py-2 pl-3 text-right">
                    {isOwner && m.status === 'eligible' && (
                      <button disabled={!!busy} onClick={() => list(m)}
                        className="px-3 py-1 rounded border border-ghost-cyan text-ghost-cyan hover:bg-ghost-cyan/10 disabled:opacity-50">
                        {busy === m.model ? 'Listing…' : `List as plan ${m.planId}`}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
