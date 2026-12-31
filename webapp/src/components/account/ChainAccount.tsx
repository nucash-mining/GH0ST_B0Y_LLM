'use client';
import Link from 'next/link';
import { useAccount, useBytecode, useReadContract } from 'wagmi';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { formatEther, parseAbi } from 'viem';
import { ACCOUNT_CHAINS, REGISTRY_ADDRESS, addressOn, chainById, type AccountChainId } from '@/lib/registry';
import { useAccountChain } from '@/lib/account-chain';
import { useSession } from '@/lib/client-session';
import { HUB_ADDRESS } from '@/lib/hub';
import { Button } from '@/components/ui/Button';

const REGISTRY_ABI = parseAbi(['function getUserCredits(address user) view returns (uint256)']);

export function ChainSelect({ compact = false }: { compact?: boolean }) {
  const { chainId, choose, switching } = useAccountChain();
  return (
    <label className="flex items-center gap-2 font-mono text-xs text-ghost-text/70">
      <span className={compact ? 'sr-only' : ''}>On-chain</span>
      <select value={chainId} disabled={switching} onChange={e => choose(Number(e.target.value) as AccountChainId)}
        className="bg-ghost-card border border-ghost-cyan/30 text-ghost-cyan font-bold rounded-lg px-3 py-2 text-sm outline-none focus:border-ghost-cyan">
        {ACCOUNT_CHAINS.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>
  );
}

/** Pick a chain, connect a wallet, and go to the chat with the account on that chain's contract. */
export function ChainAccount() {
  const { chainId, choose, onChain, switching, error } = useAccountChain();
  const { address, isConnected } = useAccount();
  const { data: session } = useSession();
  const chain = chainById(chainId);
  // The new hub takes over on a chain as soon as it is deployed there.
  const { data: hubCode } = useBytecode({ address: HUB_ADDRESS, chainId, query: { enabled: !!HUB_ADDRESS } });
  const contract = hubCode && HUB_ADDRESS ? HUB_ADDRESS : REGISTRY_ADDRESS;
  const { data: credits } = useReadContract({
    address: REGISTRY_ADDRESS, abi: REGISTRY_ABI, functionName: 'getUserCredits', args: address ? [address] : undefined, chainId,
    query: { enabled: !!address },
  });

  return (
    <div className="w-full md:w-auto rounded-xl border border-ghost-border bg-ghost-card/80 p-4 space-y-3 font-mono">
      <div className="flex flex-wrap items-center gap-3">
        <ChainSelect />
        <ConnectButton chainStatus="none" showBalance={false} accountStatus="address" label="Connect wallet" />
        {isConnected && !onChain && (
          <Button size="sm" variant="secondary" loading={switching} onClick={() => choose(chainId)}>Switch wallet to {chain.name}</Button>
        )}
        {isConnected && (
          <Link href={session ? '/chat' : '/auth/signin?callbackUrl=/chat'}><Button size="sm">{session ? 'Open chat' : 'Sign in to chat'}</Button></Link>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ghost-text/70">
        <a href={addressOn(chain, contract)} target="_blank" rel="noopener noreferrer" className="hover:text-ghost-cyan">
          Contract {contract.slice(0, 8)}…{contract.slice(-6)}
        </a>
        {credits !== undefined && <span>{Number(formatEther(credits)).toLocaleString(undefined, { maximumFractionDigits: 6 })} {chain.nativeCurrency.symbol} on this contract</span>}
      </div>
      {error && <p role="alert" className="text-[11px] text-ghost-red">{error}</p>}
    </div>
  );
}
