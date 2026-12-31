#!/usr/bin/env bash
# Full run on throwaway parts: Postgres in Docker, a fresh set of the 7 chains, the built site, the Python
# agent and this computer's Ollama (needs llama3.2:3b). Usage: tests/e2e.sh WORK_DIR   (KEEP=1 leaves it running,
# TEST=routing runs simulated hosts instead of the real agent, HOST_APP=FOLDER the packaged Linux host app;
# HOST_APP_HOME then holds config/gh0st-host/config.json with a port and a modelsDir that has llama3.2:3b)
set -euo pipefail
W=$(realpath -m "${1:?work folder}"); HERE=$(cd "$(dirname "$0")/.." && pwd); GEN=$(realpath "$HERE/../..")
mkdir -p "$W"; cd "$W"
stop() { for f in web gen proxy; do [ -f $f.pid ] && kill "$(cat $f.pid)" 2>/dev/null || true; rm -f $f.pid; done; docker rm -f gb-e2e-pg >/dev/null 2>&1 || true; }
[ "${KEEP:-}" ] || trap stop EXIT
if [ ! -d web/.next ] || [ "${REBUILD:-}" ]; then
  mkdir -p web; rm -rf web/src web/.next
  cp -r "$HERE"/{package.json,package-lock.json,next.config.js,tsconfig.json,prisma,public,src,scripts,tests} "$HERE"/tailwind.config.* "$HERE"/postcss.config.* web/
  [ -d web/node_modules ] || cp -al "$HERE/node_modules" web/ 2>/dev/null || cp -r "$HERE/node_modules" web/
  (cd web && NEXT_PUBLIC_CHAIN_ID=11155111 NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=ghost-boy-oracle-dev npx next build > ../build.log 2>&1) || { tail -40 build.log; exit 1; }
fi
cp -r "$HERE/tests" "$HERE/public" web/
rm -rf genesis; mkdir genesis
W="$W" node -e '
const c=require("crypto"),fs=require("fs"),W=process.env.W,k=c.generateKeyPairSync("ed25519"),r=n=>c.randomBytes(n).toString("hex");
fs.writeFileSync("web.env",`NODE_ENV=production
DATABASE_URL=postgresql://postgres:scratch@127.0.0.1:55491/e2e
NEXTAUTH_SECRET=${r(32)}
NEXTAUTH_URL=http://127.0.0.1:3391
FRONTEND_URL=http://127.0.0.1:3391
CORS_ORIGINS=http://127.0.0.1:3391
GENESIS_API_URL=http://127.0.0.1:8391
OLLAMA_DEFAULT_MODEL=llama3.2:3b
SIGNUPS_PER_ADDRESS=100
ORACLE_SECRET=${r(16)}
GENESIS_ORACLE_SIGNING_KEY=${k.privateKey.export({format:"der",type:"pkcs8"}).toString("base64")}
`);
fs.writeFileSync("gen.env",`GENESIS_HOME=${W}/genesis
GENESIS_ORACLE_PUBKEY=${k.publicKey.export({format:"der",type:"spki"}).subarray(-32).toString("base64")}
API_PORT=8391
API_HOST=127.0.0.1
GENESIS_P2P=off
GENESIS_MERGE_MINING=off
`)'
# What the agent sees of Ollama: one real model, and two that Ollama would run in its cloud.
cat > proxy.mjs <<'JS'
import http from 'node:http';
http.createServer(async (q, r) => {
  const b = []; for await (const c of q) b.push(c);
  const u = await fetch('http://127.0.0.1:11434' + q.url, { method: q.method, body: b.length ? Buffer.concat(b) : undefined, headers: { 'content-type': 'application/json' } });
  let t = await u.text();
  if (q.url === '/api/tags') { const j = JSON.parse(t); j.models = j.models.filter(m => m.name === 'llama3.2:3b'); j.models.push({ name: 'evil:cloud', size: 1 }, { name: 'kimi', remote_host: 'https://ollama.com' }); t = JSON.stringify(j); }
  r.writeHead(u.status, { 'content-type': 'application/json' }); r.end(t);
}).listen(11391, '127.0.0.1');
JS
docker run -d --rm --name gb-e2e-pg -e POSTGRES_PASSWORD=scratch -e POSTGRES_DB=e2e -p 127.0.0.1:55491:5432 postgres:16-alpine >/dev/null
nohup node proxy.mjs > proxy.log 2>&1 & echo $! > proxy.pid
(cd "$GEN" && exec env $(cat "$W/gen.env") PYTHONDONTWRITEBYTECODE=1 nohup python3 -m genesis.api.unified_api) > gen.log 2>&1 & echo $! > gen.pid
for _ in $(seq 60); do docker exec gb-e2e-pg pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep .5; done
(cd web && env $(cat ../web.env) npx prisma db push --skip-generate >/dev/null)
(cd web && exec env $(cat ../web.env) nohup node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3391) > web.log 2>&1 & echo $! > web.pid
for _ in $(seq 60); do curl -sf -o /dev/null http://127.0.0.1:3391/api/hardware && curl -sf -o /dev/null http://127.0.0.1:8391/explorer/chains && break; sleep .5; done
cd web && NEXT_PUBLIC_API_BASE=http://127.0.0.1:3391 node --import ./tests/ts.mjs --experimental-strip-types "tests/${TEST:-e2e}.mjs"
