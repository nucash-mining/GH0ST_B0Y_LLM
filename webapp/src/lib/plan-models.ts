/**
 * Which models have $5 plans: read from the ModelSubscriptions contract's ModelSet events, so
 * listing a model is one owner transaction (setModel) and the oracle follows on its own.
 * MODEL_SUBS_MODELS (env) only supplies names until the chain has been read, or when it can't be.
 */
import { parseAbiItem } from 'viem';
import { prisma } from './prisma';
import { MODEL_BY_ID, MODEL_SUBS_ADDRESS, modelSubsEnabled, polygonClient } from './model-subscriptions';

const MODEL_SET = parseAbiItem('event ModelSet(uint32 indexed modelId, string name, bool active)');
const FROM_BLOCK = BigInt(process.env.MODEL_SUBS_FROM_BLOCK ?? '99553519');   // ModelSubscriptions deploy block
const LOG_CHUNK = BigInt(process.env.MODEL_SUBS_LOG_CHUNK ?? '100');   // free Polygon RPCs (drpc) refuse eth_getLogs over 100 blocks
const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 60_000;          // after a failed scan
const SCAN_PAUSE_MS = 250;       // free RPCs answer 429 to faster scans
const SAVE_EVERY = 20;           // chunks between saves

export type PlanModels = {
  byId: Record<number, string>;    // every id ever listed → model (purchases of a delisted model still resolve)
  active: number[];                // ids that can be bought now
  nextId: number;                  // the id a new listing should use
  fromChain: boolean;
};

type Stored = { through: string; models: Record<string, { name: string; active: boolean }> };

let cache: { at: number; data: PlanModels } | null = null;
let syncing: Promise<PlanModels> | null = null;
let lastTry = 0;

function fromEnv(): PlanModels {
  const ids = Object.keys(MODEL_BY_ID).map(Number);
  return { byId: { ...MODEL_BY_ID }, active: ids, nextId: Math.max(0, ...ids) + 1, fromChain: false };
}

const stateKey = () => `modelsubs:models:${MODEL_SUBS_ADDRESS.toLowerCase()}`;

async function stored(): Promise<Stored | null> {
  const row = await prisma.oracleState.findUnique({ where: { key: stateKey() } });
  return row ? JSON.parse(row.value) : null;
}

async function save(st: Stored) {
  const key = stateKey(), value = JSON.stringify(st);
  await prisma.oracleState.upsert({ where: { key }, create: { key, value }, update: { value } });
}

function toPlanModels(st: Stored): PlanModels {
  const byId: Record<number, string> = { ...fromEnv().byId };
  const active: number[] = [];
  for (const [id, m] of Object.entries(st.models)) {
    byId[Number(id)] = m.name;
    if (m.active) active.push(Number(id));
  }
  const ids = Object.keys(byId).map(Number);
  return { byId, active: active.sort((a, b) => a - b), nextId: Math.max(0, ...ids) + 1, fromChain: true };
}

/** Read new listings from the chain. Progress is kept as it goes, so a scan that is cut off resumes. */
async function sync(): Promise<PlanModels> {
  const st: Stored = (await stored()) ?? { through: (FROM_BLOCK - BigInt(1)).toString(), models: {} };
  let from = BigInt(st.through) + BigInt(1);
  const head = (await polygonClient.getBlock({ blockTag: 'finalized' })).number;
  for (let n = 1; from <= head; n++) {
    const to = from + LOG_CHUNK - BigInt(1) < head ? from + LOG_CHUNK - BigInt(1) : head;
    const logs = await polygonClient.getLogs({ address: MODEL_SUBS_ADDRESS as `0x${string}`, event: MODEL_SET, fromBlock: from, toBlock: to });
    for (const l of logs) st.models[String(l.args.modelId)] = { name: String(l.args.name), active: !!l.args.active };
    st.through = to.toString();
    from = to + BigInt(1);
    if (logs.length || n % SAVE_EVERY === 0) await save(st);
    if (from <= head) await new Promise(r => setTimeout(r, SCAN_PAUSE_MS));
  }
  await save(st);
  return toPlanModels(st);
}

function refresh(): Promise<PlanModels> {
  if (!syncing) {
    lastTry = Date.now();
    syncing = sync()
      .then(data => { cache = { at: Date.now(), data }; return data; })
      .catch(async err => {
        console.error('[plan-models]', err?.shortMessage ?? err);
        const st = await stored().catch(() => null);
        return st ? toPlanModels(st) : cache?.data ?? fromEnv();
      })
      .finally(() => { syncing = null; });
  }
  return syncing;
}

/**
 * The plan model list, refreshed from chain at most every 10 minutes. The saved list is returned
 * straight away while a refresh runs, so pages never wait for a scan. `force` waits for the chain.
 */
export async function planModels(force = false): Promise<PlanModels> {
  if (!modelSubsEnabled()) return fromEnv();
  if (force) return refresh();
  if (cache && Date.now() - cache.at < REFRESH_MS) return cache.data;
  const st = await stored().catch(() => null);
  if (Date.now() - lastTry > RETRY_MS) void refresh();
  return st ? toPlanModels(st) : cache?.data ?? fromEnv();
}

export async function planModelName(id: number): Promise<string | null> {
  // An id we don't know yet may be a brand-new listing: wait for the chain then.
  return (await planModels()).byId[id] ?? (await planModels(true)).byId[id] ?? null;
}
