'use client';
import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CheckCircle, XCircle } from 'lucide-react';
import { explorer, fmtBytes, timeAgo, MERGE_MODE_LABEL, type BlockDetail } from '@/lib/explorer';
import { CHAIN_BY_ID, type ChainId } from '@/lib/chains';

export function BlockView({ chain }: { chain: ChainId }) {
  return (
    <Suspense fallback={<Loading />}>
      <BlockInner chain={chain} />
    </Suspense>
  );
}

function Loading() {
  return <div className="max-w-5xl mx-auto px-4 py-16 text-center font-mono text-sm text-ghost-cyan animate-pulse">Loading block…</div>;
}

function BlockInner({ chain }: { chain: ChainId }) {
  const meta = CHAIN_BY_ID[chain];
  const id = useSearchParams().get('id') ?? '';
  const [block, setBlock] = useState<BlockDetail | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!id) { setError('No block id given'); return; }
    setBlock(null);
    setError('');
    explorer.block(chain, id).then(setBlock).catch(e => setError(e.message));
  }, [chain, id]);

  if (error) {
    return (
      <div className="max-w-5xl mx-auto px-4 py-16 text-center space-y-3 font-mono">
        <p className="text-ghost-red text-sm">{error}</p>
        <Link href={`/explorer/${chain}`} className="text-xs text-ghost-muted hover:text-ghost-text">← back to {meta.name} chain</Link>
      </div>
    );
  }
  if (!block) return <Loading />;

  const rows: [string, React.ReactNode][] = [
    ['Hash', <Mono key="h">{block.hash}</Mono>],
    ['Previous', block.index > 0
      ? <Link key="p" href={`/explorer/${chain}/block?id=${block.previous_hash}`} className="hover:underline"><Mono>{block.previous_hash}</Mono></Link>
      : <Mono key="p">{block.previous_hash}</Mono>],
    ['Next', block.next_hash
      ? <Link key="n" href={`/explorer/${chain}/block?id=${block.next_hash}`} className="hover:underline"><Mono>{block.next_hash}</Mono></Link>
      : <span key="n" className="text-ghost-muted">chain tip</span>],
    ['Timestamp', `${block.timestamp} (${timeAgo(block.timestamp)})`],
    ['Confirmations', block.confirmations.toLocaleString()],
    ['Action', block.action ?? '—'],
    ['Producer', <Mono key="node">{block.node_id ?? '—'}</Mono>],
    ['Nonce', block.nonce.toLocaleString()],
    ['Size', fmtBytes(block.size_bytes)],
    ['Stake value', block.stake_value != null ? block.stake_value.toFixed(4) : '—'],
    ['Data hash', <Mono key="dh">{block.data_hash ?? '—'}</Mono>],
    ['Proof chain', block.algorithms.length ? block.algorithms.join(' → ') : 'SHA-256'],
  ];
  if (block.merge_mined) {
    rows.splice(1, 0,
      ['Merge-mined by', <span key="mm"><span className="text-ghost-cyan">WATTx {block.merge_mined.algo}</span>
        <span className="text-ghost-muted"> · {MERGE_MODE_LABEL[block.merge_mined.mode]}</span></span>],
      ['WATTx parent block', <Mono key="pb">{block.merge_mined.parent_block_hash}</Mono>],
    );
    if (block.tx_count != null) rows.splice(3, 0, ['Records', block.tx_count.toLocaleString()]);
  }

  return (
    <div className="max-w-5xl mx-auto px-4 py-10 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href={`/explorer/${chain}`} className="font-mono text-xs text-ghost-muted hover:text-ghost-text">← {meta.name} chain</Link>
        <div className="flex gap-2 font-mono text-xs">
          {block.index > 0 && (
            <Link href={`/explorer/${chain}/block?id=${block.index - 1}`} className="px-3 py-1 rounded border border-ghost-border text-ghost-muted hover:text-ghost-text">← #{block.index - 1}</Link>
          )}
          {block.next_hash && (
            <Link href={`/explorer/${chain}/block?id=${block.index + 1}`} className="px-3 py-1 rounded border border-ghost-border text-ghost-muted hover:text-ghost-text">#{block.index + 1} →</Link>
          )}
        </div>
      </div>

      <header className="flex flex-wrap items-center gap-4">
        <h1 className="text-3xl font-mono font-bold" style={{ color: meta.color }}>
          {meta.name} #{block.index.toLocaleString()}
        </h1>
        {block.verification && (
          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-mono text-xs ${
            block.verification.valid
              ? 'border-ghost-green/40 text-ghost-green bg-ghost-green/10'
              : 'border-ghost-red/40 text-ghost-red bg-ghost-red/10'}`}>
            {block.verification.valid ? <CheckCircle size={13} /> : <XCircle size={13} />}
            {block.verification.message}
          </span>
        )}
      </header>

      <section className="bg-ghost-card border border-ghost-border rounded-xl divide-y divide-ghost-border">
        {rows.map(([k, v]) => (
          <div key={k} className="grid sm:grid-cols-[160px_1fr] gap-1 sm:gap-4 px-5 py-3 font-mono text-xs">
            <div className="text-ghost-muted">{k}</div>
            <div className="text-ghost-text min-w-0 break-all">{v}</div>
          </div>
        ))}
      </section>

      <JsonPanel title="Payload" note="Keys that may hold user data are redacted." value={block.payload} />
      {block.x25x_proof != null && <JsonPanel title="X25X proof" value={block.x25x_proof} />}
      {block.auxpow && (
        <JsonPanel title="WATTx merged-mining proof"
          note="WATTx header + coinbase carrying GNSS‖root, coinbase branch, and this chain's branch in the 7-chain tree"
          value={block.auxpow} />
      )}
    </div>
  );
}

function Mono({ children }: { children: React.ReactNode }) {
  return <span className="font-mono break-all">{children}</span>;
}

function JsonPanel({ title, note, value }: { title: string; note?: string; value: unknown }) {
  return (
    <section className="bg-ghost-card border border-ghost-border rounded-xl overflow-hidden">
      <div className="px-5 py-3 border-b border-ghost-border flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-mono text-xs tracking-widest uppercase text-ghost-muted">{title}</h2>
        {note && <span className="font-mono text-[11px] text-ghost-muted">{note}</span>}
      </div>
      <pre className="p-5 text-[11px] font-mono text-ghost-text overflow-x-auto max-h-[480px]">
        {JSON.stringify(value, null, 2)}
      </pre>
    </section>
  );
}
