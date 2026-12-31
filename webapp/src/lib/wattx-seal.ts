/**
 * wattx-seal.ts — WATTx encrypted messaging for chat (browser and server).
 *
 * Same envelope as WATTx Core (src/wallet/messaging.cpp):
 *   key     = SHA256(SHA256(compressed secp256k1 shared point))
 *   payload = nonce(12) || AES-256-GCM ciphertext || tag(16)
 *
 * A chat request is sealed in the browser with a one-time key to the host that will run it. The
 * oracle only relays it. The host opens it in memory, runs the model on its own loopback Ollama
 * and seals the answer back to the one-time key.
 *
 * What this does not hide: the host has to see the text to run the model, and the browser gets
 * the host's public key from the oracle.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha256';

const NONCE = 12;
const TAG = 16;
export const SEAL_OVERHEAD = NONCE + TAG;

export type ChatTurn = { role: 'user' | 'assistant'; content: string };
export type JobOptions = Partial<Record<'temperature' | 'seed' | 'top_k' | 'top_p' | 'num_predict', number>>;
export type SealedRequest = {
  v: 1; t: 'req'; rid: string; model: string; ts: number;
  messages: ChatTurn[]; memory?: string; options?: JobOptions;
};
export type SealedReply = { v: 1; t: 'res'; rid: string; model: string; content: string };

export const toHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
export function fromHex(h: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(h)) throw new Error('bad hex');
  return Uint8Array.from(h.match(/../g) ?? [], x => parseInt(x, 16));
}
export function toB64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export const fromB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export type KeyPair = { priv: Uint8Array; pub: string };
export function newKeyPair(): KeyPair {
  const priv = secp256k1.utils.randomPrivateKey();
  return { priv, pub: toHex(secp256k1.getPublicKey(priv, true)) };
}
/** Key pair from 32 secret bytes (a digest or MAC). */
export function keyPairFrom(secret: Uint8Array): KeyPair {
  let priv = secret;
  while (!secp256k1.utils.isValidPrivateKey(priv)) priv = sha256(priv);
  return { priv, pub: toHex(secp256k1.getPublicKey(priv, true)) };
}
/** A compressed secp256k1 public key that is really on the curve. */
export function isPubKey(v: unknown): v is string {
  if (typeof v !== 'string' || !/^0[23][0-9a-f]{64}$/.test(v)) return false;
  try { secp256k1.ProjectivePoint.fromHex(v); return true; } catch { return false; }
}
/** Short form people can compare. */
export const fingerprint = (pub: string) => toHex(sha256(fromHex(pub))).slice(0, 16).replace(/(.{4})(?=.)/g, '$1 ');

export function sharedKey(priv: Uint8Array, pub: string): Uint8Array {
  return sha256(sha256(secp256k1.getSharedSecret(priv, pub, true)));
}

// TypeScript's DOM types want a plain ArrayBuffer behind the view.
const buf = (b: Uint8Array) => new Uint8Array(b) as unknown as BufferSource;
const aes = (raw: Uint8Array) => crypto.subtle.importKey('raw', buf(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

export async function encryptBytes(raw: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(NONCE));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(raw), buf(data)));
  const out = new Uint8Array(NONCE + ct.length);
  out.set(iv);
  out.set(ct, NONCE);
  return out;
}
export async function decryptBytes(raw: Uint8Array, payload: Uint8Array): Promise<Uint8Array> {
  if (payload.length <= SEAL_OVERHEAD) throw new Error('sealed message is too short');
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(payload.subarray(0, NONCE)) }, await aes(raw), buf(payload.subarray(NONCE))));
}

export async function sealJson(priv: Uint8Array, pub: string, value: SealedRequest | SealedReply): Promise<string> {
  return toB64(await encryptBytes(sharedKey(priv, pub), new TextEncoder().encode(JSON.stringify(value))));
}
async function openJson(priv: Uint8Array, pub: string, sealed: string): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(await decryptBytes(sharedKey(priv, pub), fromB64(sealed))));
}

/** Opens a host's answer. Request and answer share a key, so the type and id are checked too. */
export async function openReply(priv: Uint8Array, hostPub: string, sealed: string, rid: string): Promise<SealedReply> {
  const r = await openJson(priv, hostPub, sealed) as Partial<SealedReply> | null;
  if (!r || r.v !== 1 || r.t !== 'res' || r.rid !== rid || typeof r.content !== 'string') throw new Error('This answer does not belong to your message.');
  return r as SealedReply;
}

export const MAX_TURNS = 200;
export const MAX_REQUEST_CHARS = 160_000;
export const MAX_MEMORY_CHARS = 32_000;
export const REQUEST_MAX_AGE_MS = 15 * 60_000;

/** Text turns from the user and the assistant only: no system role, images, tools or other fields. */
export function cleanTurns(v: unknown): ChatTurn[] | null {
  if (!Array.isArray(v) || !v.length || v.length > MAX_TURNS) return null;
  const out: ChatTurn[] = [];
  let total = 0;
  for (const m of v) {
    if (!m || typeof m !== 'object') return null;
    const { role, content } = m as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') return null;
    if (Object.keys(m).some(k => k !== 'role' && k !== 'content')) return null;
    total += content.length;
    if (total > MAX_REQUEST_CHARS) return null;
    out.push({ role, content });
  }
  return out;
}

/** What a host does with a sealed request before anything reaches the model. */
export async function openRequest(priv: Uint8Array, clientPub: string, sealed: string, model: string): Promise<SealedRequest> {
  const r = await openJson(priv, clientPub, sealed) as Partial<SealedRequest> | null;
  if (!r || r.v !== 1 || r.t !== 'req' || typeof r.rid !== 'string' || !/^[\w-]{8,64}$/.test(r.rid)) throw new Error('not a chat request');
  if (r.model !== model) throw new Error('model does not match the job');
  if (typeof r.ts !== 'number' || Math.abs(Date.now() - r.ts) > REQUEST_MAX_AGE_MS) throw new Error('request is too old');
  const messages = cleanTurns(r.messages);
  if (!messages) throw new Error('messages are not plain text turns');
  if (r.memory !== undefined && (typeof r.memory !== 'string' || r.memory.length > MAX_MEMORY_CHARS)) throw new Error('memory is not valid');
  return { v: 1, t: 'req', rid: r.rid, model, ts: r.ts, messages, memory: r.memory, options: r.options };
}
