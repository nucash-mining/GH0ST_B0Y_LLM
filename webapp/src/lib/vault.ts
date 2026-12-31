'use client';
/**
 * GH0ST vault — the user's private data, encrypted with a key only their wallet can produce.
 *
 *   GH0ST.MD        persistent instructions + memory (like CLAUDE.md), sent as context with chats
 *   spine.json      index of everything in the vault (memories, chats, logs)
 *   chats/<id>.json full chat transcripts
 *   logs/<date>.jsonl  per-request usage log (model, tokens, credits, node)
 *
 * Every file is AES-256-GCM encrypted in the browser before it is written anywhere.
 * The key is derived from a wallet signature over a fixed message, so it never leaves
 * the browser and the oracle, the storage host and the explorer only ever see ciphertext.
 *
 * Where files live (the user picks):
 *   folder  — a folder on this computer (File System Access API; Chrome/Edge. Brave: off by default)
 *   remote  — `gh0st-vault` server on the user's own machine or VPS (works in every browser)
 *   browser — IndexedDB in this browser profile
 */

const KEY_MESSAGE = (address: string) =>
  `GH0ST_B0Y vault key v1\n\n` +
  `Signing this unlocks your private vault (chats, logs, GH0ST.MD, spine). ` +
  `It is not a transaction and costs nothing.\n\nAddress: ${address.toLowerCase()}`;

const CHECK_PLAINTEXT = 'gh0st-vault-key-check-v1';
const CHECK_FILE = '.vault-check';

// ── crypto ──────────────────────────────────────────────────────────────────

type Sealed = { v: 1; iv: string; ct: string };

const b64 = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function deriveVaultKey(signature: string): Promise<CryptoKey> {
  const sigBytes = new TextEncoder().encode(signature.toLowerCase());
  const base = await crypto.subtle.importKey('raw', sigBytes, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('gh0st-vault'), info: new TextEncoder().encode('aes-gcm-v1') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Root secret for chat history on the 7 chains (lib/chain-archive.ts). Independent of the vault key. */
export async function deriveArchiveRoot(signature: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(signature.toLowerCase()), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('gh0st-archive'), info: enc.encode('ev-llm-chains-v1') }, base, 256));
}

async function seal(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) } satisfies Sealed);
}

async function open(key: CryptoKey, sealed: string): Promise<string> {
  const s = JSON.parse(sealed) as Sealed;
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) }, key, unb64(s.ct));
  return new TextDecoder().decode(pt);
}

// ── storage backends (they only ever see ciphertext) ────────────────────────

export interface VaultStore {
  kind: 'folder' | 'remote' | 'browser';
  label: string;
  read(path: string): Promise<string | null>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
}

function cleanPath(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || p.includes('\\'))) throw new Error(`Bad vault path: ${path}`);
  return parts;
}

// IndexedDB helpers (also used to remember the folder handle / remote config)
function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('gh0st-vault', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('files');
      req.result.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet<T>(store: 'files' | 'meta', key: string): Promise<T | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(store).objectStore(store).get(key);
    r.onsuccess = () => resolve(r.result as T | undefined);
    r.onerror = () => reject(r.error);
  });
}
async function idbPut(store: 'files' | 'meta', key: string, value: unknown): Promise<void> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function idbDel(store: 'files' | 'meta', key: string): Promise<void> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function browserStore(address: string): VaultStore {
  const ns = (p: string) => `${address.toLowerCase()}/${cleanPath(p).join('/')}`;
  return {
    kind: 'browser',
    label: 'This browser (IndexedDB)',
    read: async p => (await idbGet<string>('files', ns(p))) ?? null,
    write: (p, d) => idbPut('files', ns(p), d),
    remove: p => idbDel('files', ns(p)),
  };
}

type DirHandle = FileSystemDirectoryHandle & {
  queryPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (o: { mode: 'readwrite' }) => Promise<PermissionState>;
};

export function folderSupported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

export function folderStore(root: DirHandle): VaultStore {
  async function dirFor(parts: string[], create: boolean) {
    let dir: FileSystemDirectoryHandle = root;
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create });
    return dir;
  }
  return {
    kind: 'folder',
    label: `Folder: ${root.name}`,
    async read(path) {
      const parts = cleanPath(path);
      try {
        const dir = await dirFor(parts, false);
        const fh = await dir.getFileHandle(parts[parts.length - 1]);
        return await (await fh.getFile()).text();
      } catch {
        return null;
      }
    },
    async write(path, data) {
      const parts = cleanPath(path);
      const dir = await dirFor(parts, true);
      const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
    },
    async remove(path) {
      const parts = cleanPath(path);
      try {
        const dir = await dirFor(parts, false);
        await dir.removeEntry(parts[parts.length - 1]);
      } catch { /* already gone */ }
    },
  };
}

export async function pickFolder(): Promise<DirHandle> {
  const handle = await (window as unknown as { showDirectoryPicker: (o: object) => Promise<DirHandle> })
    .showDirectoryPicker({ id: 'gh0st-vault', mode: 'readwrite' });
  await idbPut('meta', 'folder', handle);
  return handle;
}

export async function savedFolder(): Promise<DirHandle | null> {
  return (await idbGet<DirHandle>('meta', 'folder').catch(() => undefined)) ?? null;
}

/** Folder access must be re-granted after a reload; call from a click handler. */
export async function ensureFolderPermission(handle: DirHandle): Promise<boolean> {
  if (!handle.queryPermission) return true;
  if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
  return (await handle.requestPermission?.({ mode: 'readwrite' })) === 'granted';
}

export type RemoteConfig = { url: string; token: string };

export function remoteStore(cfg: RemoteConfig): VaultStore {
  const base = cfg.url.replace(/\/$/, '');
  const auth = { Authorization: `Bearer ${cfg.token}` };
  const fileUrl = (p: string) => `${base}/files/${cleanPath(p).map(encodeURIComponent).join('/')}`;
  return {
    kind: 'remote',
    label: `Vault server: ${base}`,
    async read(p) {
      const r = await fetch(fileUrl(p), { headers: auth });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Vault server error ${r.status}`);
      return r.text();
    },
    async write(p, d) {
      const r = await fetch(fileUrl(p), { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: d });
      if (!r.ok) throw new Error(`Vault server error ${r.status}`);
    },
    async remove(p) {
      await fetch(fileUrl(p), { method: 'DELETE', headers: auth });
    },
  };
}

export async function saveRemoteConfig(cfg: RemoteConfig | null) {
  if (cfg) await idbPut('meta', 'remote', cfg);
  else await idbDel('meta', 'remote');
}
export async function savedRemoteConfig(): Promise<RemoteConfig | null> {
  return (await idbGet<RemoteConfig>('meta', 'remote').catch(() => undefined)) ?? null;
}
export async function saveBackendChoice(kind: VaultStore['kind']) {
  await idbPut('meta', 'backend', kind);
}
export async function savedBackendChoice(): Promise<VaultStore['kind'] | null> {
  return (await idbGet<VaultStore['kind']>('meta', 'backend').catch(() => undefined)) ?? null;
}

// ── the vault ───────────────────────────────────────────────────────────────

export type SpineEntry = {
  id: string;
  type: 'memory' | 'chat' | 'log';
  title: string;
  path: string;
  created: string;
  updated: string;
  summary?: string;
};
export type Spine = { version: 1; address: string; entries: SpineEntry[] };

export type ChatRecord = {
  id: string;
  title: string;
  model: string;
  created: string;
  updated: string;
  messages: { role: 'user' | 'assistant' | 'system'; content: string; ts?: string }[];
};

export type UsageLine = {
  ts: string; model: string; inputTokens: number; outputTokens: number; credits: number; costUsd: number;
  paidBy?: string; private: boolean;
};

export const DEFAULT_GH0ST_MD = `# GH0ST.MD

Persistent instructions and memory for GH0ST_B0Y. This file is sent with every chat
as context (billed as input tokens), encrypted with your wallet, and stored only where
you chose to keep your vault.

## About me
-

## How I want answers
-

## Memory
`;

export class Vault {
  constructor(readonly address: string, readonly store: VaultStore, private key: CryptoKey, readonly archiveRoot: Uint8Array) {}

  /** Unlock with a wallet signature; creates the vault on first use. */
  static async unlock(address: string, store: VaultStore, signMessage: (m: string) => Promise<string>): Promise<Vault> {
    const sig = await signMessage(KEY_MESSAGE(address));
    const key = await deriveVaultKey(sig);
    const vault = new Vault(address, store, key, await deriveArchiveRoot(sig));

    const check = await store.read(CHECK_FILE);
    if (check) {
      let ok = false;
      try { ok = (await open(key, check)) === CHECK_PLAINTEXT; } catch { ok = false; }
      if (!ok) {
        throw new Error(
          'This signature does not open the vault. Either it belongs to another wallet, or your wallet ' +
          'produces a different signature each time (some hardware and smart-contract wallets do) and cannot be used as a vault key.',
        );
      }
    } else {
      // New vault: confirm the wallet signs deterministically before trusting it with data.
      const again = await signMessage(KEY_MESSAGE(address));
      if (again.toLowerCase() !== sig.toLowerCase()) {
        throw new Error('Your wallet produced two different signatures for the same message, so it cannot derive a stable vault key.');
      }
      await store.write(CHECK_FILE, await seal(key, CHECK_PLAINTEXT));
      await vault.writeText('GH0ST.MD', DEFAULT_GH0ST_MD);
      await vault.writeJson('spine.json', { version: 1, address: address.toLowerCase(), entries: [] } satisfies Spine);
    }
    return vault;
  }

  async readText(path: string): Promise<string | null> {
    const raw = await this.store.read(`${path}.enc`);
    return raw == null ? null : open(this.key, raw);
  }
  async writeText(path: string, text: string) {
    await this.store.write(`${path}.enc`, await seal(this.key, text));
  }
  async readJson<T>(path: string): Promise<T | null> {
    const t = await this.readText(path);
    return t == null ? null : (JSON.parse(t) as T);
  }
  async writeJson(path: string, value: unknown) {
    await this.writeText(path, JSON.stringify(value));
  }

  // GH0ST.MD
  async memory(): Promise<string> {
    return (await this.readText('GH0ST.MD')) ?? DEFAULT_GH0ST_MD;
  }
  async setMemory(md: string) {
    await this.writeText('GH0ST.MD', md);
    await this.touchSpine({ id: 'gh0st-md', type: 'memory', title: 'GH0ST.MD', path: 'GH0ST.MD' });
  }
  async remember(note: string) {
    const md = await this.memory();
    const line = `- ${note.replace(/\s+/g, ' ').trim()} _(${new Date().toISOString().slice(0, 10)})_`;
    const updated = /^## Memory\s*$/m.test(md) ? md.replace(/^## Memory\s*$/m, m => `${m}\n${line}`) : `${md.trimEnd()}\n\n## Memory\n${line}\n`;
    await this.setMemory(updated);
  }

  // spine
  async spine(): Promise<Spine> {
    return (await this.readJson<Spine>('spine.json')) ?? { version: 1, address: this.address.toLowerCase(), entries: [] };
  }
  private async touchSpine(e: Omit<SpineEntry, 'created' | 'updated'> & { summary?: string }) {
    const spine = await this.spine();
    const now = new Date().toISOString();
    const existing = spine.entries.find(x => x.id === e.id);
    if (existing) Object.assign(existing, e, { updated: now });
    else spine.entries.unshift({ ...e, created: now, updated: now });
    await this.writeJson('spine.json', spine);
  }

  // chats
  async saveChat(chat: ChatRecord) {
    await this.writeJson(`chats/${chat.id}.json`, chat);
    const firstUser = chat.messages.find(m => m.role === 'user')?.content ?? '';
    await this.touchSpine({
      id: `chat-${chat.id}`, type: 'chat', title: chat.title, path: `chats/${chat.id}.json`,
      summary: `${chat.messages.length} messages · ${chat.model} · ${firstUser.slice(0, 80)}`,
    });
  }
  async loadChat(id: string): Promise<ChatRecord | null> {
    return this.readJson<ChatRecord>(`chats/${id}.json`);
  }
  async deleteChat(id: string) {
    await this.store.remove(`chats/${id}.json.enc`);
    const spine = await this.spine();
    spine.entries = spine.entries.filter(e => e.id !== `chat-${id}`);
    await this.writeJson('spine.json', spine);
  }

  // logs
  async log(line: UsageLine) {
    const day = line.ts.slice(0, 10);
    const path = `logs/${day}.jsonl`;
    const prev = (await this.readText(path)) ?? '';
    await this.writeText(path, `${prev}${JSON.stringify(line)}\n`);
    await this.touchSpine({ id: `log-${day}`, type: 'log', title: `Usage ${day}`, path });
  }
  async readLog(day: string): Promise<UsageLine[]> {
    const t = await this.readText(`logs/${day}.jsonl`);
    return (t ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l) as UsageLine);
  }

  /** Decrypted copy of everything, for the user to download/back up. */
  async exportPlain(): Promise<Record<string, unknown>> {
    const spine = await this.spine();
    const out: Record<string, unknown> = { 'GH0ST.MD': await this.memory(), 'spine.json': spine };
    for (const e of spine.entries) {
      if (e.type === 'memory') continue;
      out[e.path] = await this.readText(e.path);
    }
    return out;
  }
}
