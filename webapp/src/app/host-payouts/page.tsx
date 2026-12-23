'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { formatUnits, isAddress, parseAbi } from 'viem';
import { apiFetch } from '@/lib/api';
import { GlowCard } from '@/components/ui/GlowCard';
import { Button } from '@/components/ui/Button';

const CLAIM_ABI = parseAbi([
  'function claim(uint256 e, address coin, address host, uint256 amount, bytes32[] proof)',
]);

type Claim = {
  epoch: number; coin: `0x${string}`; amount: string; proof: `0x${string}`[];
  status: 'unposted' | 'challenge' | 'claimable' | 'claimed' | 'expired'; claimableFrom: string | null;
};
type Resp = { contract: `0x${string}` | null; chainId: number; coins: { symbol: string; address: string; decimals: number }[]; claims: Claim[]; error?: string };

const STATUS: Record<Claim['status'], string> = {
  unposted: 'Payout tree built; root not posted on-chain yet',
  challenge: 'Root posted; in the 2-day review window',
  claimable: 'Ready to claim',
  claimed: 'Paid',
  expired: 'Claim window closed (unclaimed amounts roll forward to the next epoch)',
};

export default function HostPayoutsPage() {
  const { address } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const client = usePublicClient({ chainId: 137 });
  const [wallet, setWallet] = useState('');
  const [data, setData] = useState<Resp | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const w = new URLSearchParams(window.location.search).get('wallet');
    if (w && isAddress(w)) setWallet(w);
  }, []);
  useEffect(() => { if (!wallet && address) setWallet(address); }, [address, wallet]);

  const load = useCallback(async (w: string) => {
    if (!isAddress(w)) { setData(null); return; }
    setMsg(null);
    try {
      const r = await apiFetch(`/api/model-subs/claims?wallet=${w}`);
      const body = await r.json();
      if (!r.ok) throw new Error(body.error ?? 'Could not load payouts');
      setData(body);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not load payouts' });
    }
  }, []);
  useEffect(() => { load(wallet); }, [wallet, load]);

  const coin = (a: string) => data?.coins.find(c => c.address.toLowerCase() === a.toLowerCase()) ?? { symbol: a.slice(0, 8), decimals: 18 };

  async function claim(c: Claim) {
    if (!data?.contract || !client) return;
    const key = `${c.epoch}:${c.coin}`;
    setBusy(key); setMsg(null);
    try {
      await switchChainAsync({ chainId: 137 });
      const hash = await writeContractAsync({
        address: data.contract, abi: CLAIM_ABI, functionName: 'claim', chainId: 137,
        args: [BigInt(c.epoch), c.coin, wallet as `0x${string}`, BigInt(c.amount), c.proof],
      });
      setMsg({ ok: true, text: 'Claim sent, waiting for confirmation…' });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`Claim transaction failed: ${hash}`);
      const k = coin(c.coin);
      setMsg({ ok: true, text: `Paid ${formatUnits(BigInt(c.amount), k.decimals)} ${k.symbol} to ${wallet}.` });
      await load(wallet);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message.split('\n')[0] : 'Claim failed' });
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-4 py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-3xl font-mono font-bold text-ghost-green tracking-widest">HOST PAYOUTS</h1>
        <p className="text-ghost-muted font-mono text-sm">
          Each epoch (30 days), the money from $5 model plans is split among the hosts that served those subscribers.
          After a payout tree is posted on Polygon and its 2-day review window passes, anyone can send a host&apos;s claim:
          the coin always goes to the host&apos;s own wallet, and the sender pays only the gas.{' '}
          <Link href="/docs/hosting" className="text-ghost-cyan hover:underline">How payouts are worked out</Link>
        </p>
      </header>

      <GlowCard glow="green">
        <label className="block font-mono text-xs text-ghost-muted mb-2" htmlFor="wallet">Host payout wallet</label>
        <div className="flex gap-2 flex-wrap">
          <input id="wallet" value={wallet} onChange={e => setWallet(e.target.value.trim())} placeholder="0x…"
            className="flex-1 min-w-0 bg-ghost-black border border-ghost-border rounded-lg px-3 py-2 font-mono text-sm text-ghost-text" />
          {address && address.toLowerCase() !== wallet.toLowerCase() && (
            <Button variant="ghost" onClick={() => setWallet(address)}>Use connected wallet</Button>
          )}
        </div>
        {wallet && !isAddress(wallet) && <p className="mt-2 font-mono text-xs text-ghost-red">Not a valid address.</p>}
      </GlowCard>

      {msg && (
        <div className={`p-3 rounded-lg border font-mono text-xs break-all ${msg.ok ? 'border-ghost-green/40 text-ghost-green bg-ghost-green/5' : 'border-ghost-red/40 text-ghost-red bg-ghost-red/5'}`}>
          {msg.text}
        </div>
      )}

      {data && (
        <section className="bg-ghost-card border border-ghost-border rounded-xl overflow-x-auto">
          <table className="w-full font-mono text-xs">
            <thead className="text-ghost-muted text-left">
              <tr className="border-b border-ghost-border">
                <th className="px-5 py-3 font-normal">Epoch</th>
                <th className="px-3 py-3 font-normal text-right">Amount</th>
                <th className="px-3 py-3 font-normal">Status</th>
                <th className="px-5 py-3 font-normal" />
              </tr>
            </thead>
            <tbody>
              {data.claims.map(c => {
                const k = coin(c.coin);
                const key = `${c.epoch}:${c.coin}`;
                return (
                  <tr key={key} className="border-b border-ghost-border/50 last:border-0">
                    <td className="px-5 py-3 text-ghost-text">{c.epoch}</td>
                    <td className="px-3 py-3 text-right text-ghost-text">{formatUnits(BigInt(c.amount), k.decimals)} {k.symbol}</td>
                    <td className="px-3 py-3 text-ghost-muted">
                      {STATUS[c.status]}
                      {c.status === 'challenge' && c.claimableFrom && <> until {new Date(c.claimableFrom).toLocaleString()}</>}
                    </td>
                    <td className="px-5 py-3 text-right">
                      {c.status === 'claimable' && (
                        <Button loading={busy === key} disabled={!!busy || !address} onClick={() => claim(c)}>Claim</Button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!data.claims.length && (
                <tr><td colSpan={4} className="px-5 py-6 text-center text-ghost-muted">
                  No posted payouts for this wallet yet. Payout trees are built 7 days after an epoch ends.
                </td></tr>
              )}
            </tbody>
          </table>
        </section>
      )}
      {data?.claims.some(c => c.status === 'claimable') && !address && (
        <p className="font-mono text-xs text-ghost-muted">Connect any wallet with a little POL for gas to send the claim.</p>
      )}
      <p className="font-mono text-[11px] text-ghost-muted">
        Running a node? The <Link href="/docs/hosting#app" className="text-ghost-cyan hover:underline">GH0ST_B0Y Host app</Link> shows
        your running estimate for the current epoch and links here when a payout is ready.
      </p>
    </div>
  );
}
