#!/usr/bin/env node
/**
 * gh0st-vault — personal storage for your GH0ST_B0Y vault (GH0ST.MD, spine, chats, logs).
 *
 * Run it on your own computer or VPS. Files arrive already encrypted by your browser
 * with a key derived from your wallet signature; this server only ever stores ciphertext.
 *
 *   node gh0st-vault.mjs                       # http://127.0.0.1:7377, files in ~/.gh0st/vault
 *   node gh0st-vault.mjs --port 7377 --dir ~/.gh0st/vault --origin https://llm.wattxchange.app
 *   node gh0st-vault.mjs --host 0.0.0.0        # VPS: put it behind HTTPS (e.g. Cloudflare Tunnel)
 *
 * On first run it prints an access token (also saved to <dir>/../vault-token).
 * Paste the URL + token into the Vault page. Zero dependencies, Node 18+.
 */
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, rm, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve, dirname, sep } from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const PORT = Number(args.port ?? process.env.GH0ST_VAULT_PORT ?? 7377);
const HOST = args.host ?? process.env.GH0ST_VAULT_HOST ?? '127.0.0.1';
const DIR = resolve((args.dir ?? process.env.GH0ST_VAULT_DIR ?? join(homedir(), '.gh0st', 'vault')).replace(/^~/, homedir()));
const ORIGINS = (args.origin ?? process.env.GH0ST_VAULT_ORIGIN ?? 'https://llm.wattxchange.app,https://ghostboy.wattxchange.app,http://localhost:3000')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const MAX_BYTES = 8 * 1024 * 1024;
const TOKEN_FILE = join(dirname(DIR), 'vault-token');

await mkdir(DIR, { recursive: true, mode: 0o700 });
let TOKEN = process.env.GH0ST_VAULT_TOKEN;
if (!TOKEN) {
  if (existsSync(TOKEN_FILE)) TOKEN = (await readFile(TOKEN_FILE, 'utf8')).trim();
  else {
    TOKEN = randomBytes(24).toString('base64url');
    await writeFile(TOKEN_FILE, TOKEN + '\n', { mode: 0o600 });
  }
}
const tokenBuf = Buffer.from(TOKEN);

function authorized(req) {
  const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  return got.length === tokenBuf.length && timingSafeEqual(got, tokenBuf);
}

/** Map /files/a/b.enc → <DIR>/a/b.enc, refusing anything that escapes DIR. */
function filePath(urlPath) {
  const rel = decodeURIComponent(urlPath.replace(/^\/files\//, ''));
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) return null;
  const full = resolve(DIR, ...parts);
  return full.startsWith(DIR + sep) ? full : null;
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin.replace(/\/$/, ''))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    // Chrome Private Network Access: lets an https site reach this server on localhost.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

const server = createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.writeHead(204).end();

  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  if (!url.pathname.startsWith('/files/')) return res.writeHead(404).end();
  if (!authorized(req)) return res.writeHead(401).end();

  const path = filePath(url.pathname);
  if (!path) return res.writeHead(400).end('bad path');

  try {
    if (req.method === 'GET') {
      if (!existsSync(path)) return res.writeHead(404).end();
      return res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }).end(await readFile(path));
    }
    if (req.method === 'PUT') {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BYTES) return res.writeHead(413).end();
        chunks.push(c);
      }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(tmp, Buffer.concat(chunks), { mode: 0o600 });
      await rename(tmp, path); // atomic replace
      return res.writeHead(204).end();
    }
    if (req.method === 'DELETE') {
      await rm(path, { force: true });
      return res.writeHead(204).end();
    }
    res.writeHead(405).end();
  } catch (e) {
    console.error(e);
    res.writeHead(500).end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`gh0st-vault listening on http://${HOST}:${PORT}`);
  console.log(`  files:   ${DIR}`);
  console.log(`  origins: ${ORIGINS.join(', ')}`);
  console.log(`  token:   ${TOKEN}`);
});
