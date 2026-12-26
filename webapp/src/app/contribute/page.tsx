'use client';
import { apiFetch, API_BASE } from '@/lib/api';
import { useState, useEffect } from 'react';
import { useSession } from '@/lib/client-session';
import { useRouter } from 'next/navigation';
import { useAccount, useWriteContract, useWaitForTransactionReceipt, useSwitchChain, usePublicClient } from 'wagmi';
import { REGISTRY_ADDRESS, REGISTRY_CHAIN, STAKE_SYMBOL, MIN_STAKE, explorerAddress, explorerTx } from '@/lib/registry';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { parseEther } from 'viem';
import { GlowCard } from '@/components/ui/GlowCard';
import { Button } from '@/components/ui/Button';
import { CheckCircle, Link2 } from 'lucide-react';
import { AllocationBuilder, type Specs } from '@/components/provider/AllocationBuilder';
import { EMPTY_ALLOCATION, type Allocation } from '@/lib/hardware-pricing';

const CONTRACT_ADDRESS = REGISTRY_ADDRESS;
const CONTRACT_ABI = [
  {
    inputs: [
      { name: 'fingerprint',    type: 'bytes32' },
      { name: 'benchmarkScore', type: 'uint256' },
      { name: 'vramGb',         type: 'uint256' },
      { name: 'ramGb',          type: 'uint256' },
      { name: 'ollamaUrl',      type: 'string'  },
      { name: 'agentVersion',   type: 'string'  },
    ],
    name: 'registerNode',
    outputs: [],
    stateMutability: 'payable',
    type: 'function',
  },
] as const;

/** Where agent scripts are downloaded from (this site) and which API the agent talks to. */
function siteUrl() {
  return typeof window === 'undefined' ? '' : `${window.location.origin}${process.env.PAGES_BASE_PATH ?? ''}`;
}
function apiBase() {
  return API_BASE || siteUrl();
}

type Computer = { id: string; name: string; gpuModel: string | null; lastHeartbeat: string | null; agentToken: string | null };

const seenLately = (c: Computer) => !!c.lastHeartbeat && Date.now() - new Date(c.lastHeartbeat).getTime() < 5 * 60_000;

export default function ContributePage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { address: walletAddress, isConnected, chainId: walletChainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const registryClient = usePublicClient({ chainId: REGISTRY_CHAIN.id });
  const { openConnectModal } = useConnectModal();
  const { writeContractAsync, data: txHash, isPending: txPending, error: txError } = useWriteContract();
  const { isSuccess: txConfirmed } = useWaitForTransactionReceipt({ hash: txHash, chainId: REGISTRY_CHAIN.id });

  const [name, setName] = useState('');
  const [payout, setPayout] = useState('');
  const [specs, setSpecs] = useState<Specs>({ vramGb: '', cpuThreads: '', ramGb: '', storageGb: '', uploadMbps: '' });
  const [allocation, setAllocation] = useState<Allocation>({ ...EMPTY_ALLOCATION, vram: 8, cpu: 4, ram: 8, storage: 100, bandwidth: 20 });
  const [hoursPerDay, setHoursPerDay] = useState(12);
  const [loading, setLoading] = useState(false);
  const [agentToken, setAgentToken] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState('');
  const [computers, setComputers] = useState<Computer[]>([]);
  const [error, setError] = useState('');
  const [chainStep, setChainStep] = useState<'idle' | 'connecting' | 'sending' | 'confirming' | 'done'>('idle');
  const [chainNotified, setChainNotified] = useState(false);

  // After tx confirms, notify backend
  useEffect(() => {
    if (txConfirmed && txHash && walletAddress && !chainNotified) {
      setChainStep('done');
      setChainNotified(true);
      apiFetch('/api/nodes/chain-register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${agentToken}` },
        body: JSON.stringify({ txHash, walletAddress, fingerprint: null }),
      }).catch(() => {});
    }
  }, [txConfirmed, txHash, walletAddress, agentToken, chainNotified]);

  useEffect(() => {
    if (status === 'unauthenticated') router.push('/auth/signin?callbackUrl=/contribute');
  }, [status, router]);

  // Each computer has its own token, so show the ones already on this account.
  useEffect(() => {
    if (status !== 'authenticated') return;
    apiFetch('/api/nodes/my').then(r => r.json()).then(d => setComputers(d.nodes ?? [])).catch(() => {});
  }, [status, agentToken]);

  async function registerOnChain() {
    if (!isConnected) { openConnectModal?.(); return; }
    setChainStep('sending');
    try {
      // Never send the stake on whatever network the wallet happens to be on: on a chain where the
      // registry isn't deployed, the address has no code and the coins would be lost.
      if (walletChainId !== REGISTRY_CHAIN.id) await switchChainAsync({ chainId: REGISTRY_CHAIN.id });
      const code = await registryClient?.getCode({ address: CONTRACT_ADDRESS });
      if (!code || code === '0x') {
        setError(`The registry isn't deployed on ${REGISTRY_CHAIN.name} yet. Nothing was sent.`);
        setChainStep('idle');
        return;
      }
      await writeContractAsync({
        chainId: REGISTRY_CHAIN.id,
        address: CONTRACT_ADDRESS,
        abi: CONTRACT_ABI,
        functionName: 'registerNode',
        args: [
          ('0x' + '0'.repeat(64)) as `0x${string}`, // fingerprint set by agent
          BigInt(0),    // benchmarkScore set by agent
          BigInt(specs.vramGb ? parseInt(specs.vramGb) : 0),
          BigInt(specs.ramGb ? parseInt(specs.ramGb) : 0),
          '',           // ollamaUrl set by agent on first heartbeat
          '3.0.0',
        ],
        value: parseEther(MIN_STAKE),
      });
      setChainStep('confirming');
    } catch {
      setChainStep('idle');
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (Object.values(allocation).every(v => v === 0)) { setError('Share at least one component'); return; }
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch('/api/nodes/contribute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name || `${session?.user?.walletAddress?.slice(0, 8) ?? session?.user?.email?.split('@')[0] ?? 'my'}'s rig`,
          allocation,
          hoursPerDay,
          vramGb: specs.vramGb ? parseInt(specs.vramGb) : undefined,
          ramGb: specs.ramGb ? parseInt(specs.ramGb) : undefined,
          storageGb: specs.storageGb ? parseInt(specs.storageGb) : undefined,
          walletAddress: payout || session?.user?.walletAddress || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setTokenName(data.node?.name ?? '');
      setAgentToken(data.agentToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setLoading(false);
    }
  }

  if (status === 'loading') return null;

  return (
    <div className="max-w-6xl mx-auto px-4 py-12 space-y-10">
      <div className="text-center space-y-3">
        <div className="text-xs font-mono text-ghost-green tracking-widest uppercase">Hardware Network</div>
        <h1 className="text-3xl font-mono font-bold text-ghost-text">
          Contribute Your <span className="text-ghost-green">PC Hardware</span>
        </h1>
        <p className="text-ghost-muted font-mono text-sm max-w-xl mx-auto">
          Turn your idle GPU, CPU, RAM, and storage into passive income. Run the GH0ST_B0Y agent on any PC — it installs Ollama automatically and connects your hardware to the decentralized LLM network.
        </p>
      </div>

      <div className="grid grid-cols-3 gap-4 text-center">
        {[
          { v: 'Any GPU', l: 'NVIDIA, AMD, Intel Arc' },
          { v: 'CPU-only OK', l: 'No GPU required' },
          { v: 'Earn tokens', l: 'Per inference served' },
        ].map(s => (
          <GlowCard key={s.v} glow="green">
            <div className="text-ghost-green font-mono text-sm font-bold">{s.v}</div>
            <div className="text-ghost-muted font-mono text-xs mt-1">{s.l}</div>
          </GlowCard>
        ))}
      </div>

      {agentToken ? (
        <div className="space-y-6">
          <GlowCard glow="green">
            <div className="text-center space-y-2 mb-6">
              <div className="text-ghost-green font-mono text-lg font-bold">{tokenName || 'Computer'} is registered</div>
              <p className="text-ghost-muted font-mono text-xs">This is the agent token for this computer only. Keep it secret, and don&apos;t use it on another computer.</p>
              <div className="bg-ghost-darker rounded-lg px-4 py-3 font-mono text-xs text-ghost-cyan break-all border border-ghost-cyan/20">
                {agentToken}
              </div>
              <Button variant="secondary" onClick={() => { setAgentToken(null); setName(''); }}>Add another computer</Button>
            </div>

            <h3 className="text-ghost-green font-mono text-sm tracking-widest uppercase mb-3">Start Contributing</h3>
            <p className="text-ghost-muted font-mono text-xs mb-3">
              Download the agent and run it. It auto-installs Ollama and connects your hardware.
            </p>

            <div className="space-y-3">
              <div>
                <div className="text-ghost-muted font-mono text-xs mb-2 uppercase tracking-widest">Linux / macOS — one-line install</div>
                <pre className="bg-ghost-darker rounded-lg p-3 text-xs font-mono text-ghost-cyan overflow-x-auto whitespace-pre-wrap break-all">
{`curl -fsSL ${siteUrl()}/install.sh | bash -s -- --token ${agentToken} --api ${apiBase()} --site ${siteUrl()}`}
                </pre>
              </div>
              <div>
                <div className="text-ghost-muted font-mono text-xs mb-2 uppercase tracking-widest">Windows — PowerShell one-liner</div>
                <pre className="bg-ghost-darker rounded-lg p-3 text-xs font-mono text-ghost-cyan overflow-x-auto whitespace-pre-wrap break-all">
{`$env:GHOSTBOY_API="${apiBase()}"; iex (irm ${siteUrl()}/install.ps1); & "$env:USERPROFILE\\.ghostboy\\start.bat"`}
                </pre>
              </div>
              <div>
                <div className="text-ghost-muted font-mono text-xs mb-2 uppercase tracking-widest">Manual (Python 3.8+)</div>
                <pre className="bg-ghost-darker rounded-lg p-3 text-xs font-mono text-ghost-cyan overflow-x-auto whitespace-pre-wrap break-all">
{`curl -O ${siteUrl()}/ghostboy-agent.py
python3 ghostboy-agent.py --token ${agentToken} --api ${apiBase()}`}
                </pre>
              </div>
            </div>
          </GlowCard>

              {/* On-chain registration */}
          <GlowCard glow="purple">
            <div className="flex items-center gap-2 mb-3">
              <Link2 size={14} className="text-ghost-purple" />
              <h3 className="text-ghost-purple font-mono text-sm tracking-widest uppercase">
                Step 2 — Register On-Chain <span className="text-ghost-muted font-mono text-xs normal-case">(optional but recommended)</span>
              </h3>
            </div>

            <p className="text-ghost-muted font-mono text-xs mb-4 leading-relaxed">
              Stake <strong className="text-ghost-cyan">{MIN_STAKE} {STAKE_SYMBOL} on {REGISTRY_CHAIN.name}</strong> to add your node to the{' '}
              <a href={explorerAddress(CONTRACT_ADDRESS)}
                target="_blank" rel="noopener noreferrer"
                className="text-ghost-purple hover:text-ghost-cyan underline underline-offset-2">
                ComputeRegistry contract
              </a>.
              On-chain nodes are prioritised for job routing and earn {STAKE_SYMBOL} directly from job settlements.
              Your private key never leaves your wallet — the transaction is signed locally by MetaMask.
            </p>

            {chainStep === 'done' || txConfirmed ? (
              <div className="flex items-center gap-3 p-3 bg-ghost-green/10 border border-ghost-green/30 rounded-lg">
                <CheckCircle size={16} className="text-ghost-green shrink-0" />
                <div>
                  <div className="text-ghost-green font-mono text-sm font-bold">Registered on {REGISTRY_CHAIN.name}</div>
                  {txHash && (
                    <a
                      href={explorerTx(txHash)}
                      target="_blank" rel="noopener noreferrer"
                      className="text-ghost-muted font-mono text-xs hover:text-ghost-cyan"
                    >
                      {txHash.slice(0, 18)}… ↗
                    </a>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {!isConnected ? (
                  <Button variant="secondary" className="border-ghost-purple/40 text-ghost-purple" onClick={() => openConnectModal?.()}>
                    Connect Wallet
                  </Button>
                ) : (
                  <div className="flex items-center gap-3 flex-wrap">
                    <span className="text-ghost-muted font-mono text-xs">
                      {walletAddress?.slice(0, 10)}…{walletAddress?.slice(-6)}
                    </span>
                    <Button
                      variant="secondary"
                      className="border-ghost-purple/40 text-ghost-purple hover:border-ghost-purple"
                      onClick={registerOnChain}
                      loading={txPending || chainStep === 'confirming'}
                    >
                      {chainStep === 'confirming' ? 'Confirming…' : `Stake ${MIN_STAKE} ${STAKE_SYMBOL} & Register`}
                    </Button>
                  </div>
                )}
                {txError && (
                  <p className="text-ghost-red font-mono text-xs">{txError.message?.slice(0, 120)}</p>
                )}
                <p className="text-ghost-muted/60 font-mono text-xs">
                  Network: {REGISTRY_CHAIN.name} · Contract: {CONTRACT_ADDRESS.slice(0, 6)}…{CONTRACT_ADDRESS.slice(-5)} · Min stake: {MIN_STAKE} {STAKE_SYMBOL}
                </p>
              </div>
            )}
          </GlowCard>

          <GlowCard glow="cyan">
            <h3 className="text-ghost-cyan font-mono text-sm tracking-widest uppercase mb-2">What happens next</h3>
            <ul className="space-y-2 text-ghost-muted font-mono text-xs">
              <li>• Agent detects your GPU/CPU/RAM and installs Ollama if missing</li>
              <li>• Runs a benchmark test and submits your hardware score to the network</li>
              <li>• Sends a heartbeat every 60 s — your node appears on the <a href="/network" className="text-ghost-cyan hover:underline">network page</a></li>
              <li>• Chat requests route to your node when you're the best fit (VRAM, benchmark, load)</li>
              <li>• On-chain nodes earn {STAKE_SYMBOL} per job · Off-chain nodes earn token credits</li>
            </ul>
          </GlowCard>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-6">
          {computers.length > 0 && (
            <GlowCard glow="green">
              <h2 className="text-ghost-green font-mono text-xs tracking-widest uppercase mb-3">Your computers</h2>
              <ul className="divide-y divide-ghost-border">
                {computers.map(c => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                    <div className="min-w-0 font-mono">
                      <div className="text-ghost-text text-sm truncate">{c.name}</div>
                      <div className="text-ghost-muted text-[11px]">
                        {seenLately(c) ? 'Online' : c.lastHeartbeat ? 'Offline' : 'Not connected yet'}{c.gpuModel ? ` · ${c.gpuModel}` : ''}
                      </div>
                    </div>
                    <Button type="button" variant="secondary" onClick={() => { setTokenName(c.name); setAgentToken(c.agentToken); }}>
                      Token and install steps
                    </Button>
                  </li>
                ))}
              </ul>
              <p className="text-ghost-muted font-mono text-[11px] mt-3">
                To add another computer, fill in the form below. Each one gets its own token, and they can all pay the same wallet.
              </p>
            </GlowCard>
          )}
          <AllocationBuilder
            specs={specs} setSpecs={setSpecs}
            allocation={allocation} setAllocation={setAllocation}
            hoursPerDay={hoursPerDay} setHoursPerDay={setHoursPerDay}
          />

          <GlowCard glow="cyan">
            <h2 className="text-ghost-cyan font-mono text-xs tracking-widest uppercase mb-3">3 · Node details</h2>
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="text-ghost-muted font-mono text-[11px]">Node name</span>
                <input value={name} onChange={e => setName(e.target.value)} placeholder="basement-rig"
                  className="mt-1 w-full bg-ghost-darker border border-ghost-border rounded-lg px-3 py-2 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none" />
              </label>
              <label className="block">
                <span className="text-ghost-muted font-mono text-[11px]">Payout wallet</span>
                <input value={payout} onChange={e => setPayout(e.target.value)} placeholder={session?.user?.walletAddress ?? '0x…'}
                  className="mt-1 w-full bg-ghost-darker border border-ghost-border rounded-lg px-3 py-2 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none" />
              </label>
            </div>
            <p className="text-ghost-muted font-mono text-[11px] mt-3">
              You can change your allocation any time from the dashboard; the agent picks it up on its next heartbeat.
            </p>
          </GlowCard>

          {error && <p className="text-ghost-red font-mono text-xs">{error}</p>}

          <Button type="submit" className="w-full justify-center" loading={loading}>
            {computers.length ? 'Add this computer' : 'Register my hardware'}
          </Button>
        </form>
      )}
    </div>
  );
}
