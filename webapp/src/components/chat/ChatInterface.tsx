'use client';
import { localIdentity } from '@/lib/identity';
import { apiFetch } from '@/lib/api';
import { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/client-session';
import { useVault } from '@/lib/vault-context';
import { Send, Square, Plus, Lock, Unlock, Brain, Server, ShieldCheck, PanelLeft } from 'lucide-react';
import { Button } from '../ui/Button';
import { formatTokens } from '@/lib/utils';
import { modelPrice, planCovers, CREDITS_PER_USD, PLANS } from '@/lib/billing';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useWalletLock } from '@/components/auth/WalletSessionGuard';
import type { NetworkModels } from '@/lib/model-availability';
import { detectLocalHardware, loadLocalEngine, planLocal, type LocalEngine, type LocalPlan } from '@/lib/local-llm';
import type { ChatMessage } from '@/types';
import type { ChatRecord } from '@/lib/vault';
import { askNetwork } from '@/lib/chat-client';
import { archiveExchange, restoreChats, type ArchivedChat } from '@/lib/chain-archive';
import { MAX_REQUEST_CHARS } from '@/lib/wattx-seal';
import { ChainSelect } from '@/components/account/ChainAccount';
import { SafeMarkdown } from './SafeMarkdown';

const MAX_INPUT = 32_000;
const STATUS_MARK: Record<string, string> = { ready: '●', available: '◐', unavailable: '○' };

/** Where a finished chat is kept. Nothing is kept without an unlocked vault: it holds the key. */
type History = 'chains' | 'device' | 'off';
const HISTORY_KEY = 'ghostboy.history';
const HISTORY: Record<History, string> = {
  chains: 'History: on the 7 chains',
  device: 'History: this device',
  off: 'History: off',
};

function short(addr: string | null) {
  return addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : 'your wallet';
}

export function ChatInterface() {
  const { data: session } = useSession();
  const { vault, privateMode, busy: vaultBusy, unlock } = useVault();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatId, setChatId] = useState(() => crypto.randomUUID());
  const [chatCreated, setChatCreated] = useState(() => new Date().toISOString());
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [balance, setBalance] = useState<number | null>(null);
  const [sub, setSub] = useState<{ plan: string; creditsRemaining: number; creditsPerMonth: number; periodEnd: string | null } | null>(null);
  const lock = useWalletLock();
  const [model, setModel] = useState('auto');
  const [network, setNetwork] = useState<NetworkModels | null>(null);
  const [localPlan, setLocalPlan] = useState<LocalPlan | null>(null);
  const [localProgress, setLocalProgress] = useState('');
  const localRef = useRef<LocalEngine | null>(null);
  const [ownNodeOnly, setOwnNodeOnly] = useState(false);
  const [notice, setNotice] = useState('');
  const [history, setHistory] = useState<History>('chains');
  const [saved, setSaved] = useState<ArchivedChat[] | null>(null);
  const [sidebar, setSidebar] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;

  const isLocal = model === 'local';
  const effectiveModel = model === 'auto' ? network?.auto ?? 'llama3.2:3b' : model;
  const price = modelPrice(effectiveModel);
  const fmtPrice = (x: number) => (x < 0.01 ? x.toFixed(4) : x.toFixed(3));

  // What the online hardware can serve right now (refreshes; "auto" follows it)
  useEffect(() => {
    let alive = true;
    const load = () => apiFetch('/api/models').then(r => r.ok ? r.json() : null).then(d => { if (alive && d) setNetwork(d); }).catch(() => {});
    load();
    const id = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Plan the on-device model as soon as "This device" is chosen
  useEffect(() => {
    if (!isLocal || localPlan) return;
    detectLocalHardware().then(hw => setLocalPlan(planLocal(hw))).catch(() => setNotice('Could not inspect this device.'));
  }, [isLocal, localPlan]);

  useEffect(() => () => { localRef.current?.dispose(); }, []);

  useEffect(() => {
    if (!session) return;
    apiFetch('/api/user/balance').then(r => r.json()).then(d => setBalance(d.balance)).catch(() => {});
    apiFetch('/api/subscriptions').then(r => r.ok ? r.json() : null)
      .then(d => setSub(d?.subscription?.active ? d.subscription : null)).catch(() => {});
  }, [session, streaming]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    try {
      const h = localStorage.getItem(HISTORY_KEY);
      if (h && h in HISTORY) setHistory(h as History);
    } catch { /* storage blocked */ }
  }, []);
  function chooseHistory(h: History) {
    setHistory(h);
    try { localStorage.setItem(HISTORY_KEY, h); } catch { /* storage blocked */ }
  }

  // Read the wallet's own chats back from the chains once the vault is open.
  useEffect(() => {
    if (!vault) { setSaved(null); return; }
    let alive = true;
    restoreChats(vault.archiveRoot).then(c => { if (alive) setSaved(c); })
      .catch(e => { if (alive) { setSaved([]); setNotice(`Your history could not be read: ${e instanceof Error ? e.message : 'unknown error'}`); } });
    return () => { alive = false; };
  }, [vault]);

  function openSaved(c: ArchivedChat) {
    if (streaming) return;
    setChatId(c.id);
    setChatCreated(c.turns[0]?.ts ?? c.updated);
    setMessages(c.turns.map(t => ({ id: crypto.randomUUID(), role: t.role, content: t.content, timestamp: new Date(t.ts) })));
    setSidebar(false);
  }

  /** Write the last question and answer to the 7 chains, encrypted for this wallet only. */
  async function archive(question: string, answer: string, usedModel: string) {
    if (!vault || history !== 'chains' || !answer) return;
    const ts = new Date().toISOString();
    const id = chatId;
    const turns = [{ role: 'user' as const, content: question }, { role: 'assistant' as const, content: answer }];
    try {
      await archiveExchange(vault.archiveRoot, { v: 1, chat: id, model: usedModel, ts, turns });
      setSaved(prev => {
        const old = prev?.find(c => c.id === id);
        const next: ArchivedChat = { id, model: usedModel, updated: ts, title: old?.title ?? question.slice(0, 60), turns: [...(old?.turns ?? []), ...turns.map(t => ({ ...t, ts }))] };
        return [next, ...(prev ?? []).filter(c => c.id !== id)];
      });
    } catch (e) {
      setNotice(`This message was answered but not saved to your history: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
  }

  // Open a saved chat from the vault: /chat?chat=<id>
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('chat');
    if (!id || !vault) return;
    vault.loadChat(id).then(rec => {
      if (!rec) return;
      setChatId(rec.id);
      setChatCreated(rec.created);
      setModel(rec.model.startsWith('local:') ? 'local' : rec.model);
      setMessages(rec.messages.filter(m => m.role !== 'system').map(m => ({
        id: crypto.randomUUID(), role: m.role, content: m.content, timestamp: new Date(m.ts ?? rec.updated),
      })));
    }).catch(() => setNotice('Could not open that chat from your vault.'));
  }, [vault]);

  function updateAssistant(id: string, patch: Partial<ChatMessage>) {
    setMessages(prev => prev.map(m => m.id === id ? { ...m, ...patch } : m));
  }

  /** Persist the conversation + a usage line to the encrypted vault (if unlocked). */
  async function persist(usage?: ChatMessage['usage']) {
    if (!vault || history !== 'device') return;
    // let React flush the final assistant update first
    await new Promise(r => setTimeout(r, 0));
    const msgs = messagesRef.current.filter(m => !m.queued && m.content);
    if (!msgs.length) return;
    const firstUser = msgs.find(m => m.role === 'user')?.content ?? 'Chat';
    const record: ChatRecord = {
      id: chatId,
      title: firstUser.slice(0, 60),
      model: isLocal ? `local:${localPlan?.modelId ?? 'device'}` : effectiveModel,
      created: chatCreated,
      updated: new Date().toISOString(),
      messages: msgs.map(m => ({ role: m.role, content: m.content, ts: m.timestamp.toISOString() })),
    };
    try {
      await vault.saveChat(record);
      if (usage) {
        await vault.log({
          ts: new Date().toISOString(), model: isLocal ? `local:${localPlan?.modelId ?? 'device'}` : effectiveModel, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          credits: usage.credits, costUsd: usage.costUsd, paidBy: usage.paidBy, private: privateMode,
        });
      }
    } catch (e) {
      setNotice(`Vault save failed: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
  }

  async function sendMessage() {
    if (!input.trim() || streaming) return;
    const question = input.trim();
    setNotice('');

    // Network chat spends this wallet's plan: the signed-in wallet must be the one connected.
    if (!isLocal && !lock.matches) {
      setNotice(`Connect ${short(lock.sessionWallet)} (the wallet your plan is locked to) to chat.`);
      return;
    }

    if (privateMode && !vault) {
      setNotice('Private mode is on: unlock your vault first so this chat is saved encrypted.');
      return;
    }

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: question, timestamp: new Date() };
    const assistantMsg: ChatMessage = { id: crypto.randomUUID(), role: 'assistant', content: '', timestamp: new Date() };
    // Failed answers are not part of the conversation. The oldest turns go first when it gets too long.
    const turns = [...messagesRef.current.filter(m => !m.error && m.content), userMsg]
      .filter((m): m is ChatMessage & { role: 'user' | 'assistant' } => m.role !== 'system').map(m => ({ role: m.role, content: m.content }));
    for (let size = turns.reduce((n, m) => n + m.content.length, 0); (size > MAX_REQUEST_CHARS * 0.75 || turns.length > 150) && turns.length > 1;) size -= turns.shift()!.content.length;
    setMessages(prev => [...prev, userMsg, assistantMsg]);
    setInput('');
    setStreaming(true);

    const abort = new AbortController();
    abortRef.current = abort;

    try {
      const memory = vault ? await vault.memory() : undefined;

      // ── on-device: nothing leaves this machine, no credits ──
      if (isLocal) {
        if (!localPlan) throw new Error('Still checking this device…');
        if (!localRef.current) {
          setLocalProgress(`Preparing ${localPlan.label}…`);
          localRef.current = await loadLocalEngine(localPlan, p =>
            setLocalProgress(`${p.text}${p.fraction != null ? ` ${Math.round(p.fraction * 100)}%` : ''}`));
          setLocalProgress('');
        }
        const msgs = [
          { role: 'system' as const, content: localIdentity(localPlan.label) + (memory ? `\n\nGH0ST.MD — the user's persistent instructions and memory:\n\n${memory}` : '') },
          ...turns,
        ];
        let text = '';
        await localRef.current.chat(msgs, t => { text += t; updateAssistant(assistantMsg.id, { content: text }); }, abort.signal);
        const inputTokens = Math.ceil(msgs.reduce((a, m) => a + m.content.length, 0) / 4);
        const usage = { inputTokens, outputTokens: Math.ceil(text.length / 4), credits: 0, costUsd: 0, paidBy: 'local' };
        updateAssistant(assistantMsg.id, { usage, servedBy: `this device · ${localPlan.label}` });
        await persist(usage);
        await archive(question, text, `local:${localPlan.modelId}`);
        return;
      }

      updateAssistant(assistantMsg.id, { content: 'Finding a free computer', queued: true });
      const answer = await askNetwork({
        messages: turns, model, memory: memory?.slice(0, 32_000), own: ownNodeOnly, private: privateMode, signal: abort.signal,
        onHost: (h, from) => updateAssistant(assistantMsg.id, { content: `${from ? `${from} dropped out. ` : ''}Encrypted to ${h.name}, running ${h.model}`, queued: true }),
      });
      updateAssistant(assistantMsg.id, {
        content: answer.content, queued: false, tokensUsed: answer.tokensUsed, usage: answer.usage,
        servedBy: `${answer.model} on ${answer.host.name}`, hostKey: answer.host.fingerprint, hardware: answer.hardware ?? undefined,
      });
      await persist(answer.usage);
      void archive(question, answer.content, answer.model);
    } catch (err) {
      if ((err as Error).name === 'AbortError') { updateAssistant(assistantMsg.id, { content: 'Stopped', queued: false, error: true }); return; }
      updateAssistant(assistantMsg.id, { content: err instanceof Error ? err.message : 'Something went wrong', queued: false, error: true });
    } finally {
      setStreaming(false);
      abortRef.current = null;
    }
  }

  async function rememberMessage(content: string) {
    if (!vault) { setNotice('Unlock your vault to save memories to GH0ST.MD.'); return; }
    const note = content.length > 280 ? `${content.slice(0, 280)}…` : content;
    await vault.remember(note);
    setNotice('Saved to GH0ST.MD');
  }

  /** Text only: a dropped or pasted file is refused, never read. */
  function refuseFiles(e: React.DragEvent | React.ClipboardEvent) {
    const data = 'dataTransfer' in e ? e.dataTransfer : e.clipboardData;
    if (!data?.types.includes('Files')) return;
    e.preventDefault();
    setNotice('This chat takes text only. Files can\'t be sent.');
  }

  function newChat() {
    if (streaming) return;
    setSidebar(false);
    setMessages([]);
    setChatId(crypto.randomUUID());
    setChatCreated(new Date().toISOString());
    window.history.replaceState(null, '', window.location.pathname);
  }

  return (
    <div className="flex flex-1 min-h-0" onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={refuseFiles}>
      <aside className={`${sidebar ? 'flex absolute inset-y-16 left-0 z-40' : 'hidden'} md:static md:flex w-64 shrink-0 flex-col border-r border-ghost-border bg-ghost-darker font-mono`}>
        <div className="p-3"><Button size="sm" variant="secondary" className="w-full justify-center" onClick={newChat} disabled={streaming}><Plus size={14} /> New chat</Button></div>
        <nav aria-label="Your chats" className="flex-1 overflow-y-auto px-2 space-y-0.5 text-xs">
          {!vault ? <p className="px-2 text-ghost-text/70 leading-relaxed">Unlock your vault to see your chats. They are read from the 7 chains and decrypted here.</p>
            : saved === null ? <p className="px-2 text-ghost-text/70">Reading your chats from the chains…</p>
            : !saved.length ? <p className="px-2 text-ghost-text/70">No saved chats yet.</p>
            : saved.map(c => (
              <button key={c.id} onClick={() => openSaved(c)} title={new Date(c.updated).toLocaleString()}
                className={`block w-full truncate rounded-lg px-2 py-2 text-left ${c.id === chatId ? 'bg-ghost-cyan/10 text-ghost-cyan' : 'text-ghost-text hover:bg-ghost-card'}`}>{c.title}</button>
            ))}
        </nav>
        <div className="border-t border-ghost-border p-3 space-y-2 text-[11px] text-ghost-text/70">
          <select aria-label="Chat history" value={history} onChange={e => chooseHistory(e.target.value as History)}
            className="w-full bg-ghost-card border border-ghost-border text-ghost-text rounded px-2 py-1.5 outline-none focus:border-ghost-cyan">
            {(Object.keys(HISTORY) as History[]).map(h => <option key={h} value={h}>{HISTORY[h]}</option>)}
          </select>
          {history === 'chains' && <p>Encrypted for your wallet only. Blocks are permanent, so saved chats can&apos;t be deleted.</p>}
        </div>
      </aside>
    <div className="flex flex-col flex-1 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-ghost-border bg-ghost-darker">
        <div className="flex items-center gap-2 min-w-0 max-w-full">
          <button onClick={() => setSidebar(v => !v)} aria-label="Your chats" aria-expanded={sidebar} className="md:hidden text-ghost-text/70 hover:text-ghost-cyan"><PanelLeft size={16} /></button>
          <ChainSelect compact />
          <select value={model} onChange={e => setModel(e.target.value)} aria-label="Model"
            className="bg-ghost-card border border-ghost-border text-ghost-text text-xs font-mono rounded px-2 py-1 focus:border-ghost-cyan outline-none min-w-0 max-w-[14rem]">
            <option value="auto">Auto · {network?.auto ?? 'best available'}</option>
            <option value="local">This device · free &amp; private</option>
            <optgroup label="Network models (● ready ◐ fits a computer ○ offline)">
              {(network?.models ?? []).slice().sort((a, b) => b.quality - a.quality).map(m => (
                <option key={m.id} value={m.id} disabled={m.status === 'unavailable'}>
                  {STATUS_MARK[m.status]} {m.label}{m.bestTokensPerSec ? ` · ~${m.bestTokensPerSec} tok/s` : ''}
                </option>
              ))}
            </optgroup>
          </select>
          <span className="hidden sm:inline text-[11px] font-mono text-ghost-muted"
            title={isLocal ? localPlan?.why : model === 'auto' ? network?.autoReason : 'List price per million tokens'}>
            {isLocal
              ? (localPlan ? `${localPlan.label} via ${localPlan.engine} · ~${localPlan.approxMb >= 1024 ? `${(localPlan.approxMb / 1024).toFixed(1)} GB` : `${localPlan.approxMb} MB`}` : 'checking this device…')
              : `$${fmtPrice(price.inputPerMTok)}/$${fmtPrice(price.outputPerMTok)} per MTok in/out`}
          </span>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={() => setOwnNodeOnly(v => !v)}
            className={`flex items-center gap-1 text-[11px] font-mono ${ownNodeOnly ? 'text-ghost-green' : 'text-ghost-muted hover:text-ghost-text'}`}
            title="Only run on a node you operate, so nobody else's hardware sees your prompts">
            <Server size={12} /> {ownNodeOnly ? 'own node only' : 'any node'}
          </button>
          {vault ? (
            <Link href="/vault" className={`flex items-center gap-1 text-[11px] font-mono ${privateMode ? 'text-ghost-purple' : 'text-ghost-green'}`}>
              <Unlock size={12} /> {privateMode ? 'private · vault' : 'vault'}
            </Link>
          ) : session?.user.walletAddress ? (
            <button onClick={() => unlock()} disabled={vaultBusy}
              className={`flex items-center gap-1 text-[11px] font-mono ${privateMode ? 'text-ghost-purple' : 'text-ghost-muted hover:text-ghost-text'}`}>
              <Lock size={12} /> {vaultBusy ? 'unlocking…' : 'unlock vault'}
            </button>
          ) : null}
          <span className="text-xs font-mono text-ghost-muted">
            {sub && (
              <span className="text-ghost-purple" title={`${formatTokens(sub.creditsRemaining)} of ${formatTokens(sub.creditsPerMonth)} plan credits left${sub.periodEnd ? `, renews ${new Date(sub.periodEnd).toLocaleDateString()}` : ''}`}>
                {PLANS.find(p => p.id === sub.plan)?.name ?? sub.plan} · {formatTokens(sub.creditsRemaining)} left
                {!isLocal && !planCovers(sub.plan, effectiveModel) && ' (this model uses your credits)'}
                {sub.periodEnd && <span className="hidden md:inline"> · renews {new Date(sub.periodEnd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>}
                {' · '}
              </span>
            )}
            {balance !== null && `${formatTokens(balance)} credits`}
          </span>
        </div>
      </div>

      {!isLocal && lock.sessionWallet && !lock.matches && !lock.reconnecting && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-ghost-border bg-ghost-card font-mono text-[11px] text-ghost-muted">
          <span className="flex items-center gap-1">
            <Lock size={12} className="text-ghost-purple" />
            {sub ? 'Your plan' : 'Your account'} is locked to {short(lock.sessionWallet)}. Connect that wallet to chat.
          </span>
          <ConnectButton chainStatus="none" showBalance={false} accountStatus="address" />
        </div>
      )}
      {localProgress && (
        <div className="px-4 py-2 border-b border-ghost-border bg-ghost-card font-mono text-[11px] text-ghost-cyan">{localProgress}</div>
      )}
      {isLocal && localPlan && !localProgress && messages.length === 0 && (
        <div className="px-4 py-2 border-b border-ghost-border bg-ghost-card font-mono text-[11px] text-ghost-muted">
          {localPlan.why}. The first message downloads the model once; after that it runs offline.
        </div>
      )}
      {notice && (
        <div className="px-4 py-2 border-b border-ghost-border bg-ghost-card font-mono text-[11px] text-ghost-muted">{notice}</div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {messages.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full gap-3 text-ghost-muted text-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}/ghost-icon.png`} alt="" width={72} height={72} className="animate-float" />
            <p className="font-mono text-sm">Ask the Oracle anything...</p>
            <p className="font-mono text-[11px] max-w-md">
              {vault
                ? 'Each message is encrypted in your browser to the computer that answers it. Your GH0ST.MD goes with it.'
                : 'Each message is encrypted in your browser to the computer that answers it. Unlock your vault to keep a history only your wallet can read.'}
            </p>
          </div>
        )}
        {messages.map(msg => (
          <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] rounded-xl px-4 py-3 font-mono text-sm ${
              msg.role === 'user'
                ? 'bg-ghost-cyan/10 border border-ghost-cyan/20 text-ghost-text'
                : 'bg-ghost-card border border-ghost-border text-ghost-text'
            }`}>
              {msg.role === 'assistant' ? (
                msg.queued ? (
                  <p className="text-ghost-muted animate-pulse">{msg.content}</p>
                ) : (
                  msg.error ? <p role="alert" className="text-ghost-red">{msg.content}</p> : <SafeMarkdown text={msg.content || '▋'} />
                )
              ) : (
                <p className="whitespace-pre-wrap">{msg.content}</p>
              )}
              <div className="flex items-center justify-between gap-3 mt-1">
                {msg.usage?.paidBy === 'local' ? (
                  <p className="text-[11px] text-ghost-muted">{msg.servedBy} · free · stayed on this device</p>
                ) : msg.usage ? (
                  <p className="text-[11px] text-ghost-muted">
                    {msg.servedBy && <>{msg.servedBy} · </>}
                    {msg.usage.inputTokens.toLocaleString()} in · {msg.usage.outputTokens.toLocaleString()} out ·{' '}
                    {formatTokens(msg.usage.credits)} credits (${(msg.usage.credits / CREDITS_PER_USD).toFixed(4)})
                    {msg.usage.paidBy === 'subscription' && ' · plan'}
                    {msg.hardware && <> · {msg.hardware.seconds.toFixed(1)} s{msg.hardware.vramMb ? `, ${(msg.hardware.vramMb / 1024).toFixed(1)} GB GPU memory` : ''}{msg.hardware.energyWh ? `, ${msg.hardware.energyWh.toFixed(3)} Wh` : ''}</>}
                    {msg.hostKey && <span title={`Encrypted to the host key ${msg.hostKey}`}> <ShieldCheck size={11} className="inline text-ghost-green" aria-label="Encrypted" /></span>}
                  </p>
                ) : msg.tokensUsed ? (
                  <p className="text-[11px] text-ghost-muted">{formatTokens(msg.tokensUsed)} tokens</p>
                ) : <span />}
                {msg.content && !msg.queued && !msg.error && (
                  <button onClick={() => rememberMessage(msg.content)} title="Remember in GH0ST.MD"
                    className="text-ghost-muted hover:text-ghost-purple shrink-0"><Brain size={12} /></button>
                )}
              </div>
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      <div className="px-4 py-3 border-t border-ghost-border bg-ghost-darker">
        <div className="flex gap-2">
          <textarea
            value={input}
            onChange={e => setInput(e.target.value)}
            onPaste={refuseFiles}
            maxLength={MAX_INPUT}
            aria-label="Message"
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
            placeholder="Message the Oracle (text only)"
            rows={1}
            className="flex-1 bg-ghost-card border border-ghost-border rounded-lg px-4 py-2.5 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none resize-none"
            style={{ minHeight: '44px', maxHeight: '120px' }}
          />
          {streaming ? (
            <Button variant="danger" size="sm" onClick={() => { abortRef.current?.abort(); }} aria-label="Stop">
              <Square size={14} />
            </Button>
          ) : (
            <Button size="sm" onClick={sendMessage} disabled={!input.trim()} aria-label="Send"><Send size={14} /></Button>
          )}
        </div>
      </div>
    </div>
    </div>
  );
}
