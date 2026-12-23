'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { formatUnits, parseAbi } from 'viem';
import { apiFetch } from '@/lib/api';
import { useSession } from '@/lib/client-session';
import { GlowCard } from '@/components/ui/GlowCard';
import { Button } from '@/components/ui/Button';

const SUBS_ABI = parseAbi([
  'function quote(address coin, uint8 periods) view returns (uint256 amount, uint256 usdValue)',
  'function subscribe(address coin, uint32 modelId, uint8 periods, uint256 maxAmount)',
  'function subscribeNative(uint32 modelId, uint8 periods) payable',
]);
const ERC20_ABI = parseAbi([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);

type Coin = { symbol: string; address: `0x${string}`; decimals: number; native: boolean };
type Config = {
  live: boolean; address: `0x${string}` | null; chainId: number; coins: Coin[];
  models: { id: number; name: string }[]; usdPerMonth: number; creditsPerMonth: number;
  plans: { model: string; creditsRemaining: number; periodEnd: string; activeUntil: string; active: boolean }[];
};

/** Prices move between quote and inclusion; allow 1% and the contract refunds/charges the exact amount. */
const withSlippage = (x: bigint) => (x * BigInt(101)) / BigInt(100);

export function ModelPlans() {
  const { data: session } = useSession();
  const { address } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const [cfg, setCfg] = useState<Config | null>(null);
  const [modelId, setModelId] = useState(1);
  const [coinIdx, setCoinIdx] = useState(0);
  const [months, setMonths] = useState(1);
  const [quote, setQuote] = useState<bigint | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const client = usePublicClient({ chainId: cfg?.chainId ?? 137 });

  const load = useCallback(() => {
    apiFetch('/api/subscriptions/model').then(r => r.json()).then(setCfg).catch(() => setCfg(null));
  }, []);
  useEffect(load, [load, session?.user?.id]);

  const coin = cfg?.coins[coinIdx];
  useEffect(() => {
    setQuote(null);
    if (!cfg?.live || !cfg.address || !coin || !client) return;
    let stop = false;
    const read = () => client.readContract({ address: cfg.address!, abi: SUBS_ABI, functionName: 'quote', args: [coin.address, months] })
      .then(([amt]) => { if (!stop) setQuote(amt); }).catch(() => { if (!stop) setQuote(null); });
    read();
    const t = setInterval(read, 30_000);
    return () => { stop = true; clearInterval(t); };
  }, [cfg?.live, cfg?.address, coin, months, client]);

  async function subscribe() {
    if (!cfg?.address || !coin || !client || quote === null) return;
    if (!session?.user) return setMsg({ ok: false, text: 'Sign in with your wallet first.' });
    if (!address || address.toLowerCase() !== session.user.walletAddress?.toLowerCase()) {
      return setMsg({ ok: false, text: 'Connect the same wallet you signed in with.' });
    }
    setMsg(null);
    try {
      await switchChainAsync({ chainId: cfg.chainId });
      let hash: `0x${string}`;
      if (coin.native) {
        setBusy('Confirm the payment in your wallet');
        hash = await writeContractAsync({
          address: cfg.address, abi: SUBS_ABI, functionName: 'subscribeNative', args: [modelId, months],
          value: withSlippage(quote), chainId: cfg.chainId,
        });
      } else {
        const max = withSlippage(quote);
        const bal = await client.readContract({ address: coin.address, abi: ERC20_ABI, functionName: 'balanceOf', args: [address] });
        if (bal < quote) throw new Error(`Not enough ${coin.symbol} on Polygon`);
        const allowed = await client.readContract({ address: coin.address, abi: ERC20_ABI, functionName: 'allowance', args: [address, cfg.address] });
        if (allowed < max) {
          if (allowed > BigInt(0) && coin.symbol === 'USDT') {
            // USDT refuses to change a non-zero allowance directly.
            setBusy('Reset the USDT allowance in your wallet');
            const h0 = await writeContractAsync({ address: coin.address, abi: ERC20_ABI, functionName: 'approve', args: [cfg.address, BigInt(0)], chainId: cfg.chainId });
            await client.waitForTransactionReceipt({ hash: h0 });
          }
          setBusy(`Approve ${coin.symbol} in your wallet`);
          const h1 = await writeContractAsync({ address: coin.address, abi: ERC20_ABI, functionName: 'approve', args: [cfg.address, max], chainId: cfg.chainId });
          await client.waitForTransactionReceipt({ hash: h1 });
        }
        setBusy('Confirm the payment in your wallet');
        hash = await writeContractAsync({
          address: cfg.address, abi: SUBS_ABI, functionName: 'subscribe', args: [coin.address, modelId, months, max], chainId: cfg.chainId,
        });
      }
      setBusy('Waiting for Polygon to confirm');
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error('The payment transaction failed');
      setBusy('Activating your plan');
      let res: Response | null = null;
      for (let i = 0; i < 5; i++) {          // the API's RPC can lag the wallet's by a block or two
        res = await apiFetch('/api/subscriptions/model', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ txHash: hash }),
        });
        if (res.status !== 404) break;
        await new Promise(r => setTimeout(r, 3000));
      }
      const body = await res!.json().catch(() => ({}));
      if (!res!.ok) throw new Error(body.error ?? 'Could not activate the plan');
      setMsg({ ok: true, text: `${body.model} plan active until ${new Date(body.activeUntil).toLocaleDateString()}. ${Number(body.creditsRemaining).toLocaleString()} credits for this month.` });
      load();
    } catch (err) {
      const text = err instanceof Error ? err.message.split('\n')[0] : 'Payment failed';
      setMsg({ ok: false, text: /User rejected|denied/i.test(text) ? 'Cancelled in your wallet.' : text });
    } finally {
      setBusy('');
    }
  }

  if (!cfg) return null;
  const modelName = cfg.models.find(m => m.id === modelId)?.name ?? '';

  return (
    <section>
      <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-text mb-1">Model plans</h2>
      <p className="font-mono text-[11px] text-ghost-muted mb-4">
        ${cfg.usdPerMonth} a month per model, paid on Polygon in USDC, USDT, DAI, POL or ETH. Each month gives{' '}
        {cfg.creditsPerMonth.toLocaleString()} credits for that model; use beyond that comes from your credit balance.
        The price is set on-chain from Chainlink, and at least 70% of every payment goes to the people whose hardware runs the model.
      </p>
      <GlowCard glow="cyan">
        {!cfg.live ? (
          <p className="font-mono text-xs text-ghost-muted">Model plans open once the Polygon contract is deployed.</p>
        ) : (
          <div className="space-y-4">
            <div className="grid sm:grid-cols-3 gap-3 font-mono text-xs">
              <label className="space-y-1">
                <span className="text-ghost-muted">Model</span>
                <select value={modelId} onChange={e => setModelId(Number(e.target.value))}
                  className="w-full bg-ghost-darker border border-ghost-border rounded-lg px-3 py-2 text-ghost-text">
                  {cfg.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-ghost-muted">Pay with</span>
                <select value={coinIdx} onChange={e => setCoinIdx(Number(e.target.value))}
                  className="w-full bg-ghost-darker border border-ghost-border rounded-lg px-3 py-2 text-ghost-text">
                  {cfg.coins.map((c, i) => <option key={c.symbol} value={i}>{c.symbol}</option>)}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-ghost-muted">Months</span>
                <select value={months} onChange={e => setMonths(Number(e.target.value))}
                  className="w-full bg-ghost-darker border border-ghost-border rounded-lg px-3 py-2 text-ghost-text">
                  {[1, 3, 6, 12].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="font-mono text-sm text-ghost-text">
                {quote === null ? 'Getting price…'
                  : <>{Number(formatUnits(quote, coin!.decimals)).toLocaleString(undefined, { maximumFractionDigits: coin!.decimals > 6 ? 6 : 2 })} {coin!.symbol}
                    <span className="text-ghost-muted"> = ${cfg.usdPerMonth * months} for {months} month{months > 1 ? 's' : ''} of {modelName}</span></>}
              </p>
              <Button onClick={subscribe} loading={!!busy} disabled={quote === null}>
                {busy || 'Subscribe'}
              </Button>
            </div>
          </div>
        )}
        {msg && <p className={`mt-3 font-mono text-xs ${msg.ok ? 'text-ghost-green' : 'text-ghost-red'}`}>{msg.text}</p>}
        {cfg.plans.length > 0 && (
          <div className="mt-4 border-t border-ghost-border pt-3 space-y-1 font-mono text-xs">
            {cfg.plans.map(p => (
              <div key={p.model} className="flex justify-between gap-3">
                <span className="text-ghost-cyan">{p.model}</span>
                <span className="text-ghost-muted">
                  {p.active
                    ? `${p.creditsRemaining.toLocaleString()} credits left this month, paid until ${new Date(p.activeUntil).toLocaleDateString()}`
                    : `ended ${new Date(p.activeUntil).toLocaleDateString()}`}
                </span>
              </div>
            ))}
          </div>
        )}
      </GlowCard>
    </section>
  );
}
