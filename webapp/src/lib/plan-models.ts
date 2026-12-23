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

export type PlanModels = {
  byId: Record<number, string>;    // every id ever listed → model (purchases of a delisted model still resolve)
  active: number[];                // ids that can be bought now
  nextId: number;                  // the id a new listing should use
  fromChain: boolean;
};

type Stored = { through: string; models: Record<string, { name: string; active: boolean }> };

let cache: { at: number; data: PlanModels } | null = null;
let syncing: Promise<PlanModels> | null = null;

function fromEnv(): PlanModels {
  const ids = Object.keys(MODEL_BY_ID).map(Number);
  return { byId: { ...MODEL_BY_ID }, active: ids, nextId: Math.max(0, ...ids) + 1, fromChain: false };
}

async function sync(): Promise<PlanModels> {
  const address = MODEL_SUBS_ADDRESS as `0x${string}`;
  const key = `modelsubs:models:${address.toLowerCase()}`;
  const row = await prisma.oracleState.findUnique({ where: { key } });
  const st: Stored = row ? JSON.parse(row.value) : { through: (FROM_BLOCK - BigInt(1)).toString(), models: {} };
  let from = BigInt(st.through) + BigInt(1);
  const head = (await polygonClient.getBlock({ blockTag: 'finalized' })).number;
  while (from <= head) {
    const to = from + LOG_CHUNK - BigInt(1) < head ? from + LOG_CHUNK - BigInt(1) : head;
    const logs = await polygonClient.getLogs({ address, event: MODEL_SET, fromBlock: from, toBlock: to });
    for (const l of logs) st.models[String(l.args.modelId)] = { name: String(l.args.name), active: !!l.args.active };
    st.through = to.toString();
    from = to + BigInt(1);
  }
  await prisma.oracleState.upsert({ where: { key }, create: { key, value: JSON.stringify(st) }, update: { value: JSON.stringify(st) } });
  const env = fromEnv();
  const byId: Record<number, string> = { ...env.byId };
  const active: number[] = [];
  for (const [id, m] of Object.entries(st.models)) {
    byId[Number(id)] = m.name;
    if (m.active) active.push(Number(id));
  }
  const ids = Object.keys(byId).map(Number);
  return { byId, active: active.sort((a, b) => a - b), nextId: Math.max(0, ...ids) + 1, fromChain: true };
}

/** The plan model list, refreshed from chain at most every 10 minutes. */
export async function planModels(force = false): Promise<PlanModels> {
  if (!modelSubsEnabled()) return fromEnv();
  if (!force && cache && Date.now() - cache.at < REFRESH_MS) return cache.data;
  if (!syncing) {
    syncing = sync()
      .then(data => { cache = { at: Date.now(), data }; return data; })
      .catch(err => { console.error('[plan-models]', err); return cache?.data ?? fromEnv(); })
      .finally(() => { syncing = null; });
  }
  return syncing;
}

export async function planModelName(id: number): Promise<string | null> {
  return (await planModels()).byId[id] ?? null;
}
