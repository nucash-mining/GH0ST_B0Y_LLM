'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Download, FolderOpen, Globe, HardDrive, Lock, ShieldCheck, Trash2 } from 'lucide-react';
import { useSession } from '@/lib/client-session';
import { useVault } from '@/lib/vault-context';
import {
  browserStore, folderStore, folderSupported, pickFolder, remoteStore,
  saveBackendChoice, saveRemoteConfig, savedRemoteConfig,
  type Spine, type UsageLine, type VaultStore,
} from '@/lib/vault';
import { GlowCard } from '@/components/ui/GlowCard';
import { Button } from '@/components/ui/Button';
import { timeAgo } from '@/lib/explorer';
import { apiUrl } from '@/lib/api';

export default function VaultPage() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const { vault, privateMode, backend, busy, error, unlock, lock, setPrivateMode } = useVault();

  const [remoteUrl, setRemoteUrl] = useState('http://127.0.0.1:7377');
  const [remoteToken, setRemoteToken] = useState('');
  const [md, setMd] = useState('');
  const [mdSaved, setMdSaved] = useState('');
  const [spine, setSpine] = useState<Spine | null>(null);
  const [logDay, setLogDay] = useState(() => new Date().toISOString().slice(0, 10));
  const [log, setLog] = useState<UsageLine[]>([]);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (status === 'unauthenticated') router.replace('/auth/signin?callbackUrl=/vault');
  }, [status, router]);

  useEffect(() => {
    savedRemoteConfig().then(c => { if (c) { setRemoteUrl(c.url); setRemoteToken(c.token); } }).catch(() => {});
  }, []);

  const reload = useCallback(async () => {
    if (!vault) return;
    const [m, s] = await Promise.all([vault.memory(), vault.spine()]);
    setMd(m);
    setMdSaved(m);
    setSpine(s);
  }, [vault]);

  useEffect(() => { reload().catch(e => setMsg(e.message)); }, [reload]);
  useEffect(() => {
    if (vault) vault.readLog(logDay).then(setLog).catch(() => setLog([]));
  }, [vault, logDay]);

  async function chooseStore(kind: VaultStore['kind']) {
    setMsg('');
    const wallet = session?.user.walletAddress;
    if (!wallet) return;
    try {
      let store: VaultStore;
      if (kind === 'folder') store = folderStore(await pickFolder());
      else if (kind === 'remote') {
        if (!remoteToken.trim()) { setMsg('Paste the token printed by gh0st-vault.'); return; }
        const cfg = { url: remoteUrl.trim(), token: remoteToken.trim() };
        const ok = await fetch(`${cfg.url.replace(/\/$/, '')}/health`).then(r => r.ok).catch(() => false);
        if (!ok) { setMsg(`Can't reach ${cfg.url} — is gh0st-vault running, and is this site in its --origin list?`); return; }
        await saveRemoteConfig(cfg);
        store = remoteStore(cfg);
      } else store = browserStore(wallet);
      await saveBackendChoice(kind);
      lock();
      await unlock(store);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setMsg(e instanceof Error ? e.message : 'Could not open storage');
    }
  }

  async function saveMd() {
    if (!vault) return;
    await vault.setMemory(md);
    setMdSaved(md);
    setMsg('GH0ST.MD saved (encrypted)');
    reload();
  }

  async function exportAll() {
    if (!vault) return;
    const data = await vault.exportPlain();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `gh0st-vault-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function togglePrivate() {
    try {
      await setPrivateMode(!privateMode);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Failed');
    }
  }

  if (status !== 'authenticated') return null;

  const wallet = session?.user.walletAddress;
  const chats = spine?.entries.filter(e => e.type === 'chat') ?? [];
  const logs = spine?.entries.filter(e => e.type === 'log') ?? [];
  const mdTokens = Math.ceil(md.length / 4);
  const dayTotals = log.reduce((a, l) => ({ credits: a.credits + l.credits, usd: a.usd + l.costUsd, inT: a.inT + l.inputTokens, outT: a.outT + l.outputTokens }), { credits: 0, usd: 0, inT: 0, outT: 0 });

  return (
    <div className="max-w-5xl mx-auto px-4 py-10 space-y-8">
      <header className="space-y-2">
        <div className="text-xs font-mono text-ghost-purple tracking-widest uppercase">GH0ST vault</div>
        <h1 className="text-3xl font-mono font-bold text-ghost-text">Your data, your key</h1>
        <p className="text-ghost-muted font-mono text-xs max-w-2xl leading-relaxed">
          Chats, usage logs, GH0ST.MD and the spine index are encrypted in this browser with a key derived from your
          wallet signature, then stored where you choose. The oracle never receives the key or the plaintext.
        </p>
      </header>

      {!wallet && (
        <GlowCard glow="red">
          <p className="font-mono text-sm text-ghost-text">The vault is keyed to a wallet. Sign in with a wallet to use it.</p>
        </GlowCard>
      )}

      {/* Private mode */}
      <GlowCard glow="purple">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <div className="flex items-center gap-2 font-mono text-sm font-bold text-ghost-purple">
              <ShieldCheck size={16} /> Private mode {privateMode ? 'ON' : 'OFF'}
            </div>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-ghost-muted list-disc pl-4">
              <li>The oracle stores no chat content for your account: queued jobs are wiped as soon as you receive the answer.</li>
              <li>Chats are only kept in your encrypted vault.</li>
              <li>
                The node that runs a request has to read the prompt to answer it. For prompts no one else may see, turn on
                <span className="text-ghost-text"> own node only</span> in chat and run the agent on your own hardware.
              </li>
            </ul>
          </div>
          <Button variant={privateMode ? 'secondary' : 'primary'} onClick={togglePrivate}>
            {privateMode ? 'Turn off' : 'Turn on private mode'}
          </Button>
        </div>
      </GlowCard>

      {/* Storage */}
      <GlowCard glow="cyan">
        <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-cyan mb-1">Where your vault lives</h2>
        <p className="font-mono text-[11px] text-ghost-muted mb-4">
          {vault ? <>Unlocked · {vault.store.label}</> : backend ? <>Locked · last used: {backend}</> : 'Pick a storage location, then sign once to unlock.'}
        </p>
        <div className="grid md:grid-cols-3 gap-3">
          <StoreCard icon={<Globe size={16} />} title="Vault server (recommended)" active={backend === 'remote'}
            desc="Run gh0st-vault on this computer or your VPS. Works in every browser, including Brave.">
            <input value={remoteUrl} onChange={e => setRemoteUrl(e.target.value)} placeholder="http://127.0.0.1:7377"
              className="w-full bg-ghost-darker border border-ghost-border rounded px-2 py-1.5 text-xs font-mono text-ghost-text outline-none focus:border-ghost-cyan" />
            <input value={remoteToken} onChange={e => setRemoteToken(e.target.value)} placeholder="access token" type="password"
              className="w-full bg-ghost-darker border border-ghost-border rounded px-2 py-1.5 text-xs font-mono text-ghost-text outline-none focus:border-ghost-cyan" />
            <Button size="sm" className="w-full justify-center" onClick={() => chooseStore('remote')} loading={busy} disabled={!wallet}>Connect &amp; unlock</Button>
          </StoreCard>
          <StoreCard icon={<FolderOpen size={16} />} title="Folder on this computer" active={backend === 'folder'}
            desc={folderSupported() ? 'Writes encrypted files straight to a folder you pick (e.g. ~/.gh0st).' : 'Not available in this browser. Brave keeps the File System Access API off by default; use the vault server instead.'}>
            <Button size="sm" variant="secondary" className="w-full justify-center" onClick={() => chooseStore('folder')} disabled={!folderSupported() || !wallet} loading={busy}>Choose folder</Button>
          </StoreCard>
          <StoreCard icon={<HardDrive size={16} />} title="This browser" active={backend === 'browser'}
            desc="IndexedDB in this browser profile. Easiest, but clearing site data deletes it. Export backups.">
            <Button size="sm" variant="secondary" className="w-full justify-center" onClick={() => chooseStore('browser')} disabled={!wallet} loading={busy}>Use browser storage</Button>
          </StoreCard>
        </div>

        <details className="mt-4 font-mono text-[11px] text-ghost-muted">
          <summary className="cursor-pointer hover:text-ghost-text">Set up the vault server</summary>
          <pre className="mt-2 bg-ghost-darker rounded-lg p-3 overflow-x-auto text-ghost-cyan whitespace-pre-wrap">{`curl -fsSLO ${typeof window !== 'undefined' ? window.location.origin : ''}/gh0st-vault.mjs
node gh0st-vault.mjs --origin ${typeof window !== 'undefined' ? window.location.origin : 'https://your-site'}
# prints a token; files go to ~/.gh0st/vault (encrypted)
# on a VPS: --host 0.0.0.0 behind HTTPS (e.g. a Cloudflare Tunnel), then use its https URL here`}</pre>
        </details>

        <div className="flex flex-wrap items-center gap-3 mt-4">
          {vault ? (
            <>
              <Button size="sm" variant="secondary" onClick={lock}><Lock size={12} /> Lock</Button>
              <Button size="sm" variant="secondary" onClick={exportAll}><Download size={12} /> Export decrypted backup</Button>
            </>
          ) : backend && wallet ? (
            <Button size="sm" onClick={() => unlock()} loading={busy}>Unlock with wallet</Button>
          ) : null}
        </div>
        {(error || msg) && <p className={`mt-3 font-mono text-xs ${error ? 'text-ghost-red' : 'text-ghost-green'}`}>{error || msg}</p>}
      </GlowCard>

      {vault && (
        <>
          {/* GH0ST.MD */}
          <GlowCard glow="green">
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
              <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-green">GH0ST.MD</h2>
              <span className="font-mono text-[11px] text-ghost-muted">
                ≈{mdTokens.toLocaleString()} tokens of context, billed as input on every message
              </span>
            </div>
            <textarea value={md} onChange={e => setMd(e.target.value)} rows={16} spellCheck={false}
              className="w-full bg-ghost-darker border border-ghost-border rounded-lg p-3 text-xs font-mono text-ghost-text outline-none focus:border-ghost-green resize-y" />
            <div className="flex items-center gap-3 mt-3">
              <Button size="sm" onClick={saveMd} disabled={md === mdSaved}>Save</Button>
              {md !== mdSaved && <span className="font-mono text-[11px] text-ghost-muted">unsaved changes</span>}
            </div>
          </GlowCard>

          {/* Spine */}
          <GlowCard glow="cyan">
            <div className="flex items-baseline justify-between mb-3">
              <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-cyan">Spine</h2>
              <span className="font-mono text-[11px] text-ghost-muted">{spine?.entries.length ?? 0} entries · {chats.length} chats · {logs.length} log days</span>
            </div>
            {chats.length === 0 ? (
              <p className="font-mono text-xs text-ghost-muted">No saved chats yet. <Link href="/chat" className="text-ghost-cyan hover:underline">Start one</Link>.</p>
            ) : (
              <ul className="divide-y divide-ghost-border">
                {chats.map(c => (
                  <li key={c.id} className="flex items-center justify-between gap-3 py-2">
                    <Link href={`/chat?chat=${c.id.replace(/^chat-/, '')}`} className="min-w-0 group">
                      <div className="font-mono text-sm text-ghost-text truncate group-hover:text-ghost-cyan">{c.title}</div>
                      <div className="font-mono text-[11px] text-ghost-muted truncate">{c.summary} · {timeAgo(c.updated)}</div>
                    </Link>
                    <button onClick={async () => { await vault.deleteChat(c.id.replace(/^chat-/, '')); reload(); }}
                      className="text-ghost-muted hover:text-ghost-red shrink-0" title="Delete chat"><Trash2 size={14} /></button>
                  </li>
                ))}
              </ul>
            )}
          </GlowCard>

          {/* Logs */}
          <GlowCard glow="purple">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <h2 className="font-mono text-sm tracking-widest uppercase text-ghost-purple">Usage log</h2>
              <select value={logDay} onChange={e => setLogDay(e.target.value)}
                className="bg-ghost-darker border border-ghost-border text-ghost-text text-xs font-mono rounded px-2 py-1">
                {[...new Set([new Date().toISOString().slice(0, 10), ...logs.map(l => l.path.slice(5, 15))])].map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            {log.length === 0 ? (
              <p className="font-mono text-xs text-ghost-muted">No requests logged on {logDay}.</p>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full font-mono text-[11px]">
                    <thead className="text-ghost-muted text-left">
                      <tr><th className="py-1 font-normal">Time</th><th className="font-normal">Model</th><th className="font-normal text-right">In</th><th className="font-normal text-right">Out</th><th className="font-normal text-right">Credits</th><th className="font-normal text-right">USD</th></tr>
                    </thead>
                    <tbody>
                      {log.map((l, i) => (
                        <tr key={i} className="border-t border-ghost-border/50 text-ghost-text">
                          <td className="py-1">{l.ts.slice(11, 19)}</td><td>{l.model}</td>
                          <td className="text-right">{l.inputTokens.toLocaleString()}</td><td className="text-right">{l.outputTokens.toLocaleString()}</td>
                          <td className="text-right">{l.credits.toLocaleString()}</td><td className="text-right">${l.costUsd.toFixed(4)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mt-3 font-mono text-[11px] text-ghost-muted">
                  {log.length} requests · {dayTotals.inT.toLocaleString()} in / {dayTotals.outT.toLocaleString()} out ·{' '}
                  {dayTotals.credits.toLocaleString()} credits · ${dayTotals.usd.toFixed(4)}
                </p>
              </>
            )}
          </GlowCard>
        </>
      )}

      <p className="font-mono text-[11px] text-ghost-muted/70">
        Lost your wallet = lost your vault: the key cannot be recovered. Keep a decrypted export somewhere safe.
        API: <span className="text-ghost-muted">{apiUrl('/api/user/privacy')}</span>
      </p>
    </div>
  );
}

function StoreCard({ icon, title, desc, active, children }: { icon: React.ReactNode; title: string; desc: string; active?: boolean; children: React.ReactNode }) {
  return (
    <div className={`rounded-lg border p-3 space-y-2 ${active ? 'border-ghost-cyan/60 bg-ghost-cyan/5' : 'border-ghost-border bg-ghost-darker/50'}`}>
      <div className="flex items-center gap-2 font-mono text-xs font-bold text-ghost-text">{icon} {title}</div>
      <p className="font-mono text-[11px] text-ghost-muted min-h-[3rem]">{desc}</p>
      {children}
    </div>
  );
}
