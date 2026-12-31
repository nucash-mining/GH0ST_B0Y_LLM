'use client';
/**
 * chain-archive.ts — chat history kept only on the 7 EV-LLM chains.
 *
 * In the browser, each question and answer is sealed with the WATTx messaging envelope to a key
 * derived from your wallet signature. The ciphertext is cut into 7 parts, one per chain, and each
 * part is encrypted again with a key made by hash functions from that chain's X25X profile. All 7
 * parts and your wallet are needed to read it back.
 *
 * Blocks are permanent: an archived chat can't be deleted, only left unreadable.
 */
import { blake2b } from '@noble/hashes/blake2b';
import { blake2s } from '@noble/hashes/blake2s';
import { ripemd160 } from '@noble/hashes/ripemd160';
import { sha256 } from '@noble/hashes/sha256';
import { keccak_256, sha3_256, sha3_512 } from '@noble/hashes/sha3';
import { apiFetch } from './api';
import { decryptBytes, encryptBytes, fromB64, fromHex, keyPairFrom, newKeyPair, sharedKey, toB64, toHex, type ChatTurn } from './wattx-seal';
import { ARCHIVE_CHAINS, type ArchiveChain } from './archive-chains';

const join = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  p.reduce((at, x) => { out.set(x, at); return at + x.length; }, 0);
  return out;
};
const text = (s: string) => new TextEncoder().encode(s);

/** Hash functions of each chain's X25X profile (genesis/chains/x25x_proof.py) that browsers can run. */
const CHAIN_KEY: Record<ArchiveChain, (x: Uint8Array) => Uint8Array> = {
  cpu: x => sha3_256(blake2b(x)),
  gpu: x => blake2b(blake2b(x), { dkLen: 32 }),
  memory: x => sha3_512(blake2b(x)).slice(0, 32),
  storage: x => sha256(blake2b(x)),
  network: x => blake2s(join(x, ripemd160(x))),
  input: x => sha3_256(blake2b(x)),
  output: x => keccak_256(sha256(x)),
};
export const chainKey = (root: Uint8Array, chain: ArchiveChain, ref: string) => CHAIN_KEY[chain](join(root, text(`|${chain}|${ref}`)));

export const ownerTag = (root: Uint8Array) => toHex(sha256(join(root, text('|owner')))).slice(0, 32);
/** Your WATTx messaging key: the same wallet always derives the same one. */
export const messagingKey = (root: Uint8Array) => keyPairFrom(sha256(join(root, text('|messaging'))));

export type Exchange = { v: 1; chat: string; model: string; ts: string; turns: ChatTurn[] };
export type ArchivedChat = { id: string; title: string; model: string; updated: string; turns: (ChatTurn & { ts: string })[] };

export async function sealExchange(root: Uint8Array, e: Exchange): Promise<{ ref: string; parts: string[] }> {
  const once = newKeyPair();
  const sealed = join(fromHex(once.pub), await encryptBytes(sharedKey(once.priv, messagingKey(root).pub), text(JSON.stringify(e))));
  const ref = toHex(crypto.getRandomValues(new Uint8Array(16)));
  const size = Math.ceil(sealed.length / ARCHIVE_CHAINS.length);
  const parts = await Promise.all(ARCHIVE_CHAINS.map(async (c, i) =>
    toB64(await encryptBytes(chainKey(root, c, ref), sealed.subarray(i * size, (i + 1) * size)))));
  return { ref, parts };
}

export async function openExchange(root: Uint8Array, ref: string, parts: string[]): Promise<Exchange> {
  const sealed = join(...await Promise.all(ARCHIVE_CHAINS.map((c, i) => decryptBytes(chainKey(root, c, ref), fromB64(parts[i])))));
  const plain = await decryptBytes(sharedKey(messagingKey(root).priv, toHex(sealed.subarray(0, 33))), sealed.subarray(33));
  return JSON.parse(new TextDecoder().decode(plain)) as Exchange;
}

export async function archiveExchange(root: Uint8Array, e: Exchange): Promise<void> {
  const { ref, parts } = await sealExchange(root, e);
  const r = await apiFetch('/api/archive', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner: ownerTag(root), ref, parts }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `Archive failed (${r.status})`);
}

type Part = { index: number; ref: string; part: number; data: string };
async function chainParts(chain: ArchiveChain, owner: string): Promise<Part[]> {
  const all: Part[] = [];
  for (let after = 1, page = 0; page < 50; page++) {
    const r = await apiFetch(`/api/archive?chain=${chain}&owner=${owner}&after=${after}`);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'The chains could not be read');
    const { parts } = await r.json() as { parts: Part[] };
    all.push(...parts);
    if (parts.length < 200) break;
    after = parts[parts.length - 1].index;
  }
  return all;
}

/** Everything this wallet archived, newest chat first. Parts that don't decrypt are not yours and are skipped. */
export async function restoreChats(root: Uint8Array): Promise<ArchivedChat[]> {
  const owner = ownerTag(root);
  const byRef = new Map<string, string[]>();
  const perChain = await Promise.all(ARCHIVE_CHAINS.map(c => chainParts(c, owner)));
  perChain.forEach((parts, i) => parts.forEach(p => {
    const row = byRef.get(p.ref) ?? [];
    if (p.part === i && row[i] === undefined) row[i] = p.data;
    byRef.set(p.ref, row);
  }));
  const chats = new Map<string, Exchange[]>();
  await Promise.all([...byRef].map(async ([ref, parts]) => {
    if (ARCHIVE_CHAINS.some((_, i) => !parts[i])) return;
    const e = await openExchange(root, ref, parts).catch(() => null);
    if (e) chats.set(e.chat, [...(chats.get(e.chat) ?? []), e]);
  }));
  return [...chats].map(([id, list]) => {
    list.sort((a, b) => a.ts.localeCompare(b.ts));
    const last = list[list.length - 1];
    return {
      id, model: last.model, updated: last.ts, title: (list[0].turns[0]?.content ?? 'Chat').slice(0, 60),
      turns: list.flatMap(e => e.turns.map(t => ({ ...t, ts: e.ts }))),
    };
  }).sort((a, b) => b.updated.localeCompare(a.updated));
}
