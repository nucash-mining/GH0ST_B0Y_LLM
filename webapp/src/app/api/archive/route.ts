import { NextRequest } from 'next/server';
import { chatAccount } from '@/lib/chat-account';
import { ARCHIVE_CHAINS, MAX_PART_B64, type ArchiveChain } from '@/lib/archive-chains';
import { allow, readJson } from '@/lib/guard';
import { recordBlock } from '@/lib/genesis-ledger';

export const dynamic = 'force-dynamic';

const GENESIS_API_URL = (process.env.GENESIS_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');
const TAG = /^[0-9a-f]{32}$/;
const DAY = 24 * 3600_000;
const USER_PER_DAY = 200, ALL_PER_DAY = 5_000;   // each exchange is one block on every chain, forever

/** POST { owner, ref, parts[7] } — writes one encrypted exchange to the 7 chains. The oracle keeps no copy. */
export async function POST(req: NextRequest) {
  const who = await chatAccount(req, 'archive', 20);
  if (who.error) return who.error;
  const read = await readJson(req, MAX_PART_B64 * 7 + 2_000);
  if ('error' in read) return read.error;
  const { owner, ref, parts } = read.body;
  if (typeof owner !== 'string' || !TAG.test(owner) || typeof ref !== 'string' || !TAG.test(ref) || !Array.isArray(parts) || parts.length !== ARCHIVE_CHAINS.length
    || parts.some(p => typeof p !== 'string' || p.length < 40 || p.length > MAX_PART_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(p))) {
    return Response.json({ error: 'Invalid archive record' }, { status: 400 });
  }
  if (!allow(`archive-day:${who.userId}`, USER_PER_DAY, DAY) || !allow('archive-day:all', ALL_PER_DAY, DAY)) {
    return Response.json({ error: 'The daily limit for chat history on the chains is reached' }, { status: 429 });
  }

  const blocks = await Promise.all(ARCHIVE_CHAINS.map(async (chain, part) => {
    for (let i = 0; i < 4; i++) {   // another block can take the tip first
      const index = await recordBlock(chain, 'sealed_chat', { owner, ref, part, of: ARCHIVE_CHAINS.length, data: parts[part] });
      if (index !== null) return index;
      await new Promise(r => setTimeout(r, 300 * (i + 1)));
    }
    return null;
  }));
  if (blocks.includes(null)) return Response.json({ error: 'Not all 7 chains accepted this message, so it is not in your history' }, { status: 502 });
  return Response.json({ ok: true, blocks: Object.fromEntries(ARCHIVE_CHAINS.map((c, i) => [c, blocks[i]])) });
}

/** GET ?chain=&owner=&after= — encrypted parts under one owner tag, for the owner's browser to open. */
export async function GET(req: NextRequest) {
  const who = await chatAccount(req, 'archive-read', 120);
  if (who.error) return who.error;
  const q = req.nextUrl.searchParams;
  const chain = q.get('chain') as ArchiveChain, owner = q.get('owner') ?? '', after = Math.max(0, Math.floor(Number(q.get('after')) || 0));
  if (!ARCHIVE_CHAINS.includes(chain) || !TAG.test(owner)) return Response.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const r = await fetch(`${GENESIS_API_URL}/explorer/${chain}/archive?owner=${owner}&after=${after}&limit=200`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Response.json(await r.json());
  } catch (err) {
    console.error('[archive]', (err as Error).message);
    return Response.json({ error: 'The chains could not be read' }, { status: 503 });
  }
}
