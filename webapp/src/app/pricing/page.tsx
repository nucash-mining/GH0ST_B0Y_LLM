'use client';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAccount, useSendTransaction, useSwitchChain } from 'wagmi';
import { parseEther } from 'viem';
import { Check, Server, ShieldCheck } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { useSession } from '@/lib/client-session';
import { GlowCard } from '@/components/ui/GlowCard';
import { Button } from '@/components/ui/Button';
import { CryptoPayment } from '@/components/payment/CryptoPayment';
import { ModelPlans } from '@/components/payment/ModelPlans';
import {
  CREDITS_PER_USD, PLANS, PROVIDER_SHARE, maxIncludedUsd, planCredits, type Plan,
} from '@/lib/billing';
import { LADDER } from '@/lib/model-ladder';
import { ELECTRICITY_USD_PER_KWH, HOST_MARGIN, REFERENCE, modelEnergy, tokensPerUsd } from '@/lib/energy-pricing';
import { formatTokens } from '@/lib/utils';

const usd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x < 1 ? x.toFixed(3) : x.toFixed(2)}`;

// Payments are verified on NEXT_PUBLIC_CHAIN_ID (lib/web3.ts): send them there, never on whatever
// network the wallet happens to be on (it would be unverifiable, so no credits).
const PAYMENT_CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? 11155111);
const RECEIVER = process.env.NEXT_PUBLIC_PAYMENT_RECEIVER as `0x${string}` | undefined;
const ETH_PRICE = Number(process.env.NEXT_PUBLIC_ETH_PRICE_USD ?? 3000);

export default function PricingPage() {
  const { data: session } = useSession();
  const router = useRouter();
  const { isConnected, chainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();
  const [loading, setLoading] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showCrypto, setShowCrypto] = useState(false);

  function requireSignIn() {
    if (session) return true;
    router.push('/auth/signin?callbackUrl=/pricing');
    return false;
  }

  async function payCard(planId: string) {
    if (!requireSignIn()) return;
    setLoading(`card-${planId}`);
    setMsg(null);
    try {
      const res = await apiFetch('/api/payments/stripe/create-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: planId }),
      });
      const body = await res.json();
      if (!res.ok || !body.url) throw new Error(body.error ?? 'Card checkout unavailable');
      window.location.href = body.url;
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Checkout failed' });
    } finally {
      setLoading(null);
    }
  }

  async function payEth(plan: Plan) {
    if (!requireSignIn()) return;
    if (!session?.user.walletAddress) { setMsg({ ok: false, text: 'ETH payments need a wallet sign-in (the payment must come from that wallet).' }); return; }
    if (!isConnected || !RECEIVER) { setMsg({ ok: false, text: 'Connect your wallet first.' }); return; }
    setLoading(`eth-${plan.id}`);
    setMsg(null);
    try {
      const eth = ((plan.priceUsd / ETH_PRICE) * 1.01).toFixed(6); // 1% buffer for price drift
      if (chainId !== PAYMENT_CHAIN_ID) await switchChainAsync({ chainId: PAYMENT_CHAIN_ID });
      const hash = await sendTransactionAsync({ chainId: PAYMENT_CHAIN_ID, to: RECEIVER, value: parseEther(eth) });
      setMsg({ ok: true, text: 'Payment sent, waiting for confirmation…' });
      // Verify (retry while the tx confirms)
      for (let i = 0; i < 20; i++) {
        const res = await apiFetch('/api/subscriptions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planId: plan.id, txHash: hash }),
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok) {
          setMsg({ ok: true, text: `${plan.name} active: ${formatTokens(body.creditsRemaining)} credits until ${new Date(body.periodEnd).toLocaleDateString()}` });
          return;
        }
        if (res.status !== 400) throw new Error(body.error ?? 'Verification failed');
        await new Promise(r => setTimeout(r, 6000));
      }
      throw new Error(`Couldn't confirm ${hash} yet. It will still count: open Account later or contact support with the hash.`);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Payment failed' });
    } finally {
      setLoading(null);
    }
  }

  const glows: ('cyan' | 'purple' | 'green')[] = ['cyan', 'purple', 'green'];

  return (
    <div className="max-w-6xl mx-auto px-4 py-16 space-y-14">
      <header className="text-center space-y-3">
        <h1 className="text-4xl font-mono font-bold text-ghost-cyan tracking-widest">ORACLE ACCESS</h1>
        <p className="text-ghost-muted font-mono text-sm max-w-2xl mx-auto">
          Pay per token, like the Claude API: input and output tokens are priced separately and depend on model size.
          Or subscribe for a monthly allowance with bonus usage.
        </p>
        <p className="text-ghost-green font-mono text-xs">✦ New accounts receive 10,000 free credits</p>
      </header>

      {msg && (
        <div className={`max-w-2xl mx-auto p-3 rounded-lg border font-mono text-xs text-center ${msg.ok ? 'border-ghost-green/40 text-ghost-green bg-ghost-green/5' : 'border-ghost-red/40 text-ghost-red bg-ghost-red/5'}`}>
          {msg.text}
        </div>
      )}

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
        <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text mb-4">Monthly plans</h2>
        <div className="grid md:grid-cols-3 gap-5">
          {PLANS.map((p, i) => {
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
                <ul className="space-y-2 my-5 flex-1">
                  {p.features.map(f => (
                    <li key={f} className="flex gap-2 text-xs font-mono text-ghost-text">
                      <Check size={12} className="text-ghost-green shrink-0 mt-0.5" /> {f}
                    </li>
                  ))}
                </ul>
                <div className="space-y-2">
                  <Button className="w-full justify-center" variant={i === 1 ? 'primary' : 'secondary'} loading={loading === `card-${p.id}`} onClick={() => payCard(p.id)}>
                    Subscribe with card
                  </Button>
                  <Button className="w-full justify-center" variant="ghost" loading={loading === `eth-${p.id}`} onClick={() => payEth(p)} disabled={!RECEIVER}>
                    Pay 1 month in ETH (~{(p.priceUsd / ETH_PRICE).toFixed(4)})
                  </Button>
                </div>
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
            <li>• $5 model plans: {Math.round(PROVIDER_SHARE * 100)}% of each plan is paid on Polygon, in the coin the subscriber used, to the hosts that served <span className="text-ghost-text">that subscriber</span>, split by the work each did. Unused allowance is still paid to hosts.</li>
            <li>• Monthly credit plans only include as much usage as their price can cover: at most the plan price ÷ {PROVIDER_SHARE} (a ${PLANS[0].priceUsd} plan can include up to ${maxIncludedUsd(PLANS[0].priceUsd).toFixed(2)}). So a subscriber using their full allowance still pays providers in full.</li>
            <li>• Components the network is short on earn a bigger slice: see <Link href="/stats" className="text-ghost-cyan hover:underline">network stats</Link>.</li>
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

      {/* Top-ups */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text">Pay as you go</h2>
          <span className="font-mono text-[11px] text-ghost-muted">Credits never expire</span>
        </div>
        <div className="flex flex-wrap gap-3">
          <Button variant="secondary" loading={loading === 'card-starter'} onClick={() => payCard('starter')}>$5 card top-up · 500K credits</Button>
          <Button variant="ghost" onClick={() => { if (requireSignIn()) setShowCrypto(v => !v); }}>{showCrypto ? 'Hide' : 'Top up with'} ETH</Button>
        </div>
        {showCrypto && <div className="max-w-xl"><CryptoPayment onSuccess={() => setMsg({ ok: true, text: 'Credits added.' })} /></div>}
      </section>

      <p className="text-center font-mono text-[11px] text-ghost-muted">
        Run your own GH0ST_B0Y instance? See the <Link href="/node-program" className="text-ghost-cyan hover:underline">node program</Link>.
      </p>
    </div>
  );
}
