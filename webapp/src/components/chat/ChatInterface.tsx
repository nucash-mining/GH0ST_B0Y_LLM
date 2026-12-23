'use client';
import { apiFetch } from '@/lib/api';
import { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/client-session';
import { useVault } from '@/lib/vault-context';
import { Send, Square, Trash2, Lock, Unlock, Brain, Server } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { Button } from '../ui/Button';
import { formatTokens } from '@/lib/utils';
import { modelPrice, CREDITS_PER_USD, PLANS } from '@/lib/billing';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useWalletLock } from '@/components/auth/WalletSessionGuard';
import type { NetworkModels } from '@/lib/model-availability';
import { detectLocalHardware, loadLocalEngine, planLocal, type LocalEngine, type LocalPlan } from '@/lib/local-llm';
import type { ChatMessage } from '@/types';
import type { ChatRecord } from '@/lib/vault';

const POLL_MS = 2000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000; // 5 min

const STATUS_MARK: Record<string, string> = { ready: '●', available: '◐', cluster: '◍', unavailable: '○' };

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
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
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

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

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
    if (!vault) return;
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

  async function pollForResult(jobId: string, assistantId: string) {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    let dots = 0;

    pollRef.current = setInterval(async () => {
      if (Date.now() > deadline) {
        clearInterval(pollRef.current!);
        pollRef.current = null;
        updateAssistant(assistantId, { content: 'Request timed out — no node picked it up in time. Try again when more nodes are online.', queued: false });
        setStreaming(false);
        return;
      }

      dots = (dots + 1) % 4;
      updateAssistant(assistantId, {
        content: `Waiting for ${ownNodeOnly ? 'your node' : 'a network node'}${''.padEnd(dots, '.')}`,
        queued: true,
      });

      try {
        const res = await apiFetch(`/api/chat/poll?jobId=${jobId}`);
        const data = await res.json();

        if (data.status === 'completed' || data.status === 'failed') {
          clearInterval(pollRef.current!);
          pollRef.current = null;
          updateAssistant(assistantId, data.status === 'completed'
            ? { content: data.result ?? '', tokensUsed: data.tokensUsed ?? 0, queued: false }
            : { content: 'Node returned an error processing your request.', queued: false });
          setStreaming(false);
          if (data.status === 'completed') persist();
        }
      } catch { /* ignore poll errors, keep trying */ }
    }, POLL_MS);
  }

  async function sendMessage() {
    if (!input.trim() || streaming) return;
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

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: input.trim(), timestamp: new Date() };
    const assistantMsg: ChatMessage = { id: crypto.randomUUID(), role: 'assistant', content: '', timestamp: new Date() };
    const history = [...messagesRef.current, userMsg].map(m => ({ role: m.role, content: m.content }));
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
          ...(memory ? [{ role: 'system' as const, content: `GH0ST.MD — the user's persistent instructions and memory:\n\n${memory}` }] : []),
          ...history,
        ];
        let text = '';
        await localRef.current.chat(msgs, t => { text += t; updateAssistant(assistantMsg.id, { content: text }); }, abort.signal);
        const inputTokens = Math.ceil(msgs.reduce((a, m) => a + m.content.length, 0) / 4);
        const usage = { inputTokens, outputTokens: Math.ceil(text.length / 4), credits: 0, costUsd: 0, paidBy: 'local' };
        updateAssistant(assistantMsg.id, { usage, servedBy: `this device · ${localPlan.label}` });
        await persist(usage);
        return;
      }

      const res = await apiFetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history, model, memory, private: privateMode, ownNodeOnly }),
        signal: abort.signal,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Request failed (${res.status})`);
      }

      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const data = await res.json();
        if (data.queued && data.jobId) {
          updateAssistant(assistantMsg.id, { content: 'Waiting for a network node...', queued: true });
          await pollForResult(data.jobId, assistantMsg.id);
          return;
        }
        throw new Error(data.error || 'Unexpected response');
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let text = '';
      let usage: ChatMessage['usage'];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n\n');
        buf = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = JSON.parse(line.slice(6));
          if (data.token) {
            text += data.token;
            updateAssistant(assistantMsg.id, { content: text });
          }
          if (data.done) {
            usage = data.usage;
            updateAssistant(assistantMsg.id, { tokensUsed: data.tokensUsed, usage: data.usage, servedBy: data.model });
          }
          if (data.error) throw new Error(data.error);
        }
      }
      await persist(usage);
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      updateAssistant(assistantMsg.id, { content: `Error: ${err instanceof Error ? err.message : 'Unknown error'}`, queued: false });
    } finally {
      if (!pollRef.current) setStreaming(false);
      abortRef.current = null;
    }
  }

  async function rememberMessage(content: string) {
    if (!vault) { setNotice('Unlock your vault to save memories to GH0ST.MD.'); return; }
    const note = content.length > 280 ? `${content.slice(0, 280)}…` : content;
    await vault.remember(note);
    setNotice('Saved to GH0ST.MD');
  }

  function newChat() {
    setMessages([]);
    setChatId(crypto.randomUUID());
    setChatCreated(new Date().toISOString());
    window.history.replaceState(null, '', window.location.pathname);
  }

  return (
    <div className="flex flex-col h-full">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-ghost-border bg-ghost-darker">
        <div className="flex items-center gap-2">
          <select value={model} onChange={e => setModel(e.target.value)} aria-label="Model"
            className="bg-ghost-card border border-ghost-border text-ghost-text text-xs font-mono rounded px-2 py-1 focus:border-ghost-cyan outline-none max-w-[14rem]">
            <option value="auto">Auto · {network?.auto ?? 'best available'}</option>
            <option value="local">This device · free &amp; private</option>
            <optgroup label="Network models (● loaded ◐ fits a node ◍ pooled ○ offline)">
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
                {sub.periodEnd && <span className="hidden md:inline"> · renews {new Date(sub.periodEnd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>}
                {' · '}
              </span>
            )}
            {balance !== null && `${formatTokens(balance)} credits`}
          </span>
          <button onClick={newChat} className="text-ghost-muted hover:text-ghost-red transition-colors" title="New chat">
            <Trash2 size={14} />
          </button>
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
            <span className="text-5xl animate-float">👻</span>
            <p className="font-mono text-sm">Ask the Oracle anything...</p>
            <p className="font-mono text-[11px] max-w-md">
              {vault
                ? 'Your GH0ST.MD is sent as context with each message, and this chat is saved encrypted to your vault.'
                : 'Unlock your vault to use GH0ST.MD memory and keep an encrypted copy of your chats only your wallet can read.'}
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
                  <ReactMarkdown className="prose prose-invert prose-sm max-w-none prose-pre:bg-ghost-darker">
                    {msg.content || '▋'}
                  </ReactMarkdown>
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
                  </p>
                ) : msg.tokensUsed ? (
                  <p className="text-[11px] text-ghost-muted">{formatTokens(msg.tokensUsed)} tokens</p>
                ) : <span />}
                {msg.content && !msg.queued && (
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
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
            placeholder="Message the Oracle... (Enter to send, Shift+Enter for newline)"
            rows={1}
            className="flex-1 bg-ghost-card border border-ghost-border rounded-lg px-4 py-2.5 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none resize-none"
            style={{ minHeight: '44px', maxHeight: '120px' }}
          />
          {streaming ? (
            <Button variant="danger" size="sm" onClick={() => { abortRef.current?.abort(); if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } setStreaming(false); }}>
              <Square size={14} />
            </Button>
          ) : (
            <Button size="sm" onClick={sendMessage} disabled={!input.trim()}><Send size={14} /></Button>
          )}
        </div>
      </div>
    </div>
  );
}
