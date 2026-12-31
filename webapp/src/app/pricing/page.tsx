'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Check, Server, ShieldCheck } from 'lucide-react';
import { GlowCard } from '@/components/ui/GlowCard';
import { Button } from '@/components/ui/Button';
import { ModelPlans } from '@/components/payment/ModelPlans';
import {
  CREDITS_PER_USD, PLANS, PROVIDER_SHARE, maxIncludedUsd, planAdds, planCredits,
} from '@/lib/billing';
import { LADDER } from '@/lib/model-ladder';
import { ELECTRICITY_USD_PER_KWH, HOST_MARGIN, REFERENCE, modelEnergy, tokensPerUsd } from '@/lib/energy-pricing';
import { apiFetch } from '@/lib/api';
import { formatTokens } from '@/lib/utils';

const usd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x < 1 ? x.toFixed(3) : x.toFixed(2)}`;

export default function PricingPage() {
  const glows: ('cyan' | 'purple' | 'green')[] = ['cyan', 'purple', 'green'];
  const [ready, setReady] = useState<Set<string> | null>(null);   // models a computer online can answer with
  useEffect(() => {
    apiFetch('/api/models').then(r => r.ok ? r.json() : null)
      .then((d: { models: { id: string; status: string }[] } | null) => d && setReady(new Set(d.models.filter(m => m.status === 'ready').map(m => m.id))))
      .catch(() => {});
  }, []);

  return (
    <div className="max-w-6xl mx-auto px-4 py-16 space-y-14">
      <header className="text-center space-y-3">
        <h1 className="text-4xl font-mono font-bold text-ghost-cyan tracking-widest">ORACLE ACCESS</h1>
      </header>

      {/* Per-token rates */}
      <section>
        <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text mb-1">Usage rates</h2>
        <p className="font-mono text-[11px] text-ghost-muted mb-4 max-w-4xl">
          Per million tokens (MTok), priced from the electricity a host spends running each model at
          ${ELECTRICITY_USD_PER_KWH.toFixed(2)}/kWh, plus a {Math.round(HOST_MARGIN * 100)}% host margin, divided by the
          {' '}{Math.round(PROVIDER_SHARE * 100)}% of every payment that goes to hosts. Generating a token costs far more
          energy than reading one, so output is priced much higher than input. 1 USD = {CREDITS_PER_USD.toLocaleString()} credits.
          Your GH0ST.MD is sent with each message and billed as input, the same way CLAUDE.md is.
        </p>
        <div className="overflow-x-auto bg-ghost-card border border-ghost-border rounded-xl">
          <table className="w-full font-mono text-xs">
            <thead className="text-ghost-muted text-left">
              <tr className="border-b border-ghost-border">
                <th className="px-5 py-3 font-normal">Model</th>
                <th className="px-3 py-3 font-normal text-right">Size</th>
                <th className="px-3 py-3 font-normal text-right">Host electricity / MTok out</th>
                <th className="px-3 py-3 font-normal text-right">Input / MTok</th>
                <th className="px-3 py-3 font-normal text-right">Output / MTok</th>
                <th className="px-5 py-3 font-normal text-right">A $5 model plan covers</th>
              </tr>
            </thead>
            <tbody>
              {LADDER.map(m => {
                const e = modelEnergy(m.id);
                return (
                  <tr key={m.id} className="border-b border-ghost-border/50 last:border-0">
                    <td className="px-5 py-3 text-ghost-cyan">{m.id}</td>
                    <td className="px-3 py-3 text-right text-ghost-muted">{m.diskGb} GB</td>
                    <td className="px-3 py-3 text-right text-ghost-muted">{usd(e.outputCostPerMTok)}</td>
                    <td className="px-3 py-3 text-right text-ghost-text">{usd(e.inputPerMTok)}</td>
                    <td className="px-3 py-3 text-right text-ghost-text">{usd(e.outputPerMTok)}</td>
                    <td className="px-5 py-3 text-right text-ghost-muted">{formatTokens(Math.floor(tokensPerUsd(m.id) * 5))} tokens</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="font-mono text-[11px] text-ghost-muted mt-3 max-w-4xl">
          Energy measured on an {REFERENCE.host} running {REFERENCE.model}: {REFERENCE.decodeTps} tokens/s generating at
          {' '}{REFERENCE.decodeGpuW} W of GPU power, plus {25} W for the rest of the computer and a 90% efficient power supply,
          then scaled by model size (each generated token reads the whole model from memory). Plan coverage assumes a typical
          chat of 3 prompt tokens per generated token. Other models are priced by their size.{' '}
          <Link href="/docs/hosting" className="text-ghost-cyan hover:underline">How hosting and payouts work</Link>
        </p>
      </section>

      <ModelPlans />

      {/* Plans */}
      <section>
        <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text mb-1">Monthly plans</h2>
        <p className="font-mono text-[11px] text-ghost-muted mb-4">From the smallest models to the biggest: each plan includes every model of the plan before it. Models a plan doesn&apos;t
          cover are paid from your credits. These open when card payments do. The $5 model plans above can be paid for now.</p>
        <div className="grid md:grid-cols-3 gap-5">
          {PLANS.map((p, i) => {
            const adds = planAdds(p), top = adds[adds.length - 1];
            const bonus = Math.round((p.includedUsd / p.priceUsd - 1) * 100);
            return (
              <GlowCard key={p.id} glow={glows[i]} className={`flex flex-col relative ${i === 1 ? 'ring-1 ring-ghost-purple/40' : ''}`}>
                {i === 1 && (
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2 px-3 py-0.5 bg-ghost-purple text-ghost-black font-mono text-xs font-bold rounded-full">POPULAR</div>
                )}
                <div className="font-mono font-bold text-ghost-cyan text-xl">{p.name}</div>
                <div className="text-3xl font-mono font-bold text-ghost-text mt-1">${p.priceUsd}<span className="text-sm text-ghost-muted font-normal"> / mo</span></div>
                <div className="font-mono text-sm text-ghost-green mt-3">
                  ${p.includedUsd.toFixed(2)} of usage <span className="text-ghost-muted">(+{bonus}%)</span>
                </div>
                <div className="font-mono text-[11px] text-ghost-muted">{formatTokens(planCredits(p))} credits per month</div>
                <div className="font-mono text-[11px] text-ghost-muted">about {formatTokens(Math.floor(tokensPerUsd(top.id) * p.includedUsd))} tokens with {top.id}, its biggest model</div>
                <div className="font-mono text-xs text-ghost-text mt-4 mb-1">{i === 0 ? 'Models' : `${PLANS[i - 1].name} models, plus`}</div>
                <ul className="space-y-1 font-mono text-xs">
                  {adds.map(m => (
                    <li key={m.id} className="flex justify-between gap-3">
                      <span className="text-ghost-cyan">{m.label}</span>
                      {ready && <span className={ready.has(m.id) ? 'text-ghost-green' : 'text-ghost-muted'}>{ready.has(m.id) ? 'online' : 'no host yet'}</span>}
                    </li>
                  ))}
                </ul>
                <ul className="space-y-2 my-5 flex-1">
                  {p.features.map(f => (
                    <li key={f} className="flex gap-2 text-xs font-mono text-ghost-text">
                      <Check size={12} className="text-ghost-green shrink-0 mt-0.5" /> {f}
                    </li>
                  ))}
                </ul>
                <Button className="w-full justify-center" variant="secondary" disabled>Pay with card (coming soon)</Button>
              </GlowCard>
            );
          })}
        </div>
      </section>

      {/* Host economics */}
      <section className="grid md:grid-cols-2 gap-5">
        <GlowCard glow="green">
          <div className="flex items-center gap-2 font-mono text-sm font-bold text-ghost-green mb-3">
            <Server size={16} /> Hosts get paid on every request
          </div>
          <ul className="space-y-2 font-mono text-xs text-ghost-muted">
            <li>• Paying with credits: the node that serves a request earns <span className="text-ghost-text">{Math.round(PROVIDER_SHARE * 100)}% of its list price</span>, which is {Math.round(HOST_MARGIN * 100)}% more than the electricity it used at ${ELECTRICITY_USD_PER_KWH.toFixed(2)}/kWh.</li>
            <li>• $5 model plans: {Math.round(PROVIDER_SHARE * 100)}% of each plan is paid on Polygon, in the coin the subscriber used, to the hosts that served <span className="text-ghost-text">that subscriber</span>, split by the work each did. If a subscriber sends nothing, their plan is split by the work each host did for that model&apos;s other subscribers.</li>
            <li>• Monthly credit plans only include as much usage as their price can cover: at most the plan price ÷ {PROVIDER_SHARE} (a ${PLANS[0].priceUsd} plan can include up to ${maxIncludedUsd(PLANS[0].priceUsd).toFixed(2)}). So a subscriber using their full allowance still pays providers in full.</li>
          </ul>
          <Link href="/contribute" className="inline-block mt-4 font-mono text-xs text-ghost-green hover:underline">Estimate what your hardware earns →</Link>
        </GlowCard>
        <GlowCard glow="purple">
          <div className="flex items-center gap-2 font-mono text-sm font-bold text-ghost-purple mb-3">
            <ShieldCheck size={16} /> Private by choice
          </div>
          <ul className="space-y-2 font-mono text-xs text-ghost-muted">
            <li>• Turn on private mode and the oracle keeps no chat content for your account.</li>
            <li>• Chats, logs, GH0ST.MD and your spine are encrypted with a key from your wallet signature and stored on your machine or VPS.</li>
            <li>• Want no one else&apos;s hardware to see a prompt? Use own-node-only mode with your own agent.</li>
          </ul>
          <Link href="/vault" className="inline-block mt-4 font-mono text-xs text-ghost-purple hover:underline">Open your vault →</Link>
        </GlowCard>
      </section>

      <p className="text-center font-mono text-[11px] text-ghost-muted">
        Run your own GH0ST_B0Y instance? See the <Link href="/node-program" className="text-ghost-cyan hover:underline">node program</Link>.
      </p>
    </div>
  );
}
