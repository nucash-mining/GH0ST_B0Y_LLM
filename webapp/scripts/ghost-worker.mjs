#!/usr/bin/env node
/**
 * GHOST worker for the oracle (run from webapp/ with the oracle's env, under pm2).
 *
 *  - every minute: POST /api/subscriptions/ghost/poll so paid GHOST invoices get their plans.
 *  - every hour:   sample GHOST/USD from Coinpaprika (Qutrade is GHOST's only live market). It reads
 *    the copy wattx-stats keeps on this machine, and only asks Coinpaprika itself if there is none:
 *    the free limit covers the whole machine. When
 *    Coinpaprika can't answer, Qutrade itself is asked. A missed sample is retried every 10 minutes.
 *  - every 10 min: once the feed's minInterval has passed, post the median of the last 24h of
 *    samples to the CappedPriceFeed, clamped to its per-post cap. With fewer than 6 samples in
 *    24h it posts nothing, so the feed goes stale after 2 days and GHOST payments pause on their
 *    own rather than run on an old price. Posting needs GHOST_FEED_REPORTER_KEY (the feed's
 *    reporter, a hot key that lives only in this box's oracle env).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createPublicClient, createWalletClient, http, parseAbi, formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { polygon } from 'viem/chains';

const PORT = process.env.PORT || '3000';
const SECRET = process.env.ORACLE_SECRET || '';
const FEED = process.env.GHOST_FEED_ADDRESS || '';
const KEY = process.env.GHOST_FEED_REPORTER_KEY || '';
const RPC = process.env.MODEL_SUBS_RPC || 'https://polygon.drpc.org';
const SAMPLES = process.env.GHOST_PRICE_SAMPLES || path.join(os.homedir(), '.config/ghostboy-oracle/ghost-price-samples.json');
const PRICE_URL = 'https://api.coinpaprika.com/v1/tickers/ghost-ghost';
const QUTRADE_URL = 'https://qutrade.io/api/v2/spot_markets';
const SHARED = process.env.PAPRIKA_FILE || path.join(os.homedir(), 'wattx-stats/paprika.json');
const MIN_SAMPLES = 6;
const DAY = 86_400;

const FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function minInterval() view returns (uint32)',
  'function maxStepBps() view returns (uint16)',
  'function reporter() view returns (address)',
  'function post(int256)',
]);
const pub = createPublicClient({ chain: polygon, transport: http(RPC) });
const account = /^0x[0-9a-fA-F]{64}$/.test(KEY) ? privateKeyToAccount(KEY) : null;
const wallet = account ? createWalletClient({ account, chain: polygon, transport: http(RPC) }) : null;
const log = (...a) => console.log(new Date().toISOString(), ...a);

function readSamples() {
  try { return JSON.parse(fs.readFileSync(SAMPLES, 'utf8')); } catch { return []; }
}

/** GHOST from the shared copy; undefined when this machine doesn't keep one. */
function sharedPrice() {
  let d;
  try { d = JSON.parse(fs.readFileSync(SHARED, 'utf8')); } catch { return undefined; }
  if (Date.now() - d.triedAt > 2 * 3600_000 && Date.now() > d.blockedUntil) return undefined;   // nobody is keeping it
  const g = d.usd?.['ghost-ghost'];
  if (!g || Date.now() - d.at > 20 * 60_000) return { why: Date.now() < d.blockedUntil ? 'Coinpaprika limit reached' : 'no fresh copy yet' };
  return { price: g.price, updated: g.updated };
}

/** GHOST from Coinpaprika. Throws when there is no price from the last 2 hours. */
async function paprikaPrice() {
  let g = sharedPrice();
  if (g?.why) throw new Error(g.why);
  if (!g) {
    const r = await fetch(PRICE_URL, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`Coinpaprika HTTP ${r.status}`);
    const d = await r.json();
    g = { price: d?.quotes?.USD?.price, updated: d?.last_updated };
  }
  const price = Number(g.price), at = Date.parse(g.updated) / 1000;
  if (!(price > 0) || !(Date.now() / 1000 - at < 2 * 3600)) throw new Error(`Coinpaprika price stale or missing (${g.updated})`);
  return price;
}

/**
 * Backup: Qutrade itself, where GHOST trades. Last trade kept inside the current bid and ask. Refused
 * when nothing traded in 24h, the spread is over 15%, or the USDT and BTC markets differ by over 15%.
 */
async function qutradePrice() {
  const r = await fetch(QUTRADE_URL, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Qutrade HTTP ${r.status}`);
  const m = (await r.json())?.payload;
  const read = pair => {
    const { last, bid, ask, trades } = m?.[pair] ?? {};
    const [l, b, a] = [last, bid, ask].map(Number);
    if (!(l > 0 && b > 0 && a >= b && Number(trades) > 0) || a / b > 1.15) throw new Error(`Qutrade ${pair} market too thin`);
    return Math.min(Math.max(l, b), a);
  };
  const usd = read('GHOST_USDT'), viaBtc = read('GHOST_BTC') * read('BTC_USDT');
  if (Math.max(usd, viaBtc) / Math.min(usd, viaBtc) > 1.15) throw new Error(`Qutrade markets disagree ($${usd} and $${viaBtc})`);
  return usd;
}

async function sample() {
  const last = readSamples().at(-1);
  if (last && Date.now() / 1000 - last.t < 55 * 60) return;
  const why = [];
  for (const [name, get] of [['Coinpaprika', paprikaPrice], ['Qutrade', qutradePrice]]) {
    try {
      const price = await get();
      const now = Math.floor(Date.now() / 1000);
      const keep = readSamples().filter(s => now - s.t <= 2 * DAY);
      keep.push({ t: now, usd: price });
      fs.mkdirSync(path.dirname(SAMPLES), { recursive: true });
      fs.writeFileSync(SAMPLES, JSON.stringify(keep));
      return log(`GHOST sample $${price} from ${name}${why.length ? ` (${why[0]})` : ''}`);
    } catch (e) { why.push(e.message); }
  }
  log('price sample skipped:', why.join('; '));
}

async function maybePost() {
  if (!/^0x[0-9a-fA-F]{40}$/.test(FEED) || !wallet) return;
  try {
    const [[, answer, , updatedAt], minInterval, step, reporter] = await Promise.all([
      pub.readContract({ address: FEED, abi: FEED_ABI, functionName: 'latestRoundData' }),
      pub.readContract({ address: FEED, abi: FEED_ABI, functionName: 'minInterval' }),
      pub.readContract({ address: FEED, abi: FEED_ABI, functionName: 'maxStepBps' }),
      pub.readContract({ address: FEED, abi: FEED_ABI, functionName: 'reporter' }),
    ]);
    if (reporter.toLowerCase() !== account.address.toLowerCase()) return log('not the feed reporter:', account.address);
    const chainNow = Number((await pub.getBlock()).timestamp);        // the contract checks block time
    if (chainNow < Number(updatedAt) + Number(minInterval) + 120) return;
    const now = Math.floor(Date.now() / 1000);
    const recent = readSamples().filter(s => now - s.t <= DAY).map(s => s.usd).sort((a, b) => a - b);
    if (recent.length < MIN_SAMPLES) return log(`only ${recent.length} price samples in 24h; not posting`);
    const mid = recent.length >> 1;
    const median = recent.length % 2 ? recent[mid] : (recent[mid - 1] + recent[mid]) / 2;
    let target = BigInt(Math.round(median * 1e8));
    const room = (answer * BigInt(Number(step) - 1)) / BigInt(10_000);   // one bp under the cap
    if (target > answer + room) target = answer + room;
    if (target < answer - room) target = answer - room;
    if (target <= BigInt(0)) return;
    const hash = await wallet.writeContract({ address: FEED, abi: FEED_ABI, functionName: 'post', args: [target] });
    const rc = await pub.waitForTransactionReceipt({ hash });
    const bal = await pub.getBalance({ address: account.address });
    log(`posted GHOST $${Number(target) / 1e8} (median $${median}, ${recent.length} samples) tx ${hash} ${rc.status}; reporter ${formatEther(bal)} POL left`);
    if (bal < BigInt(1e17)) log('WARNING: reporter is low on POL for gas');
  } catch (e) { log('feed post failed:', e.shortMessage || e.message); }
}

// Once ModelSubscriptions' 7-day timelock on the wGHOST proposal is over, send applyCoin(wGHOST)
// from the reporter key. applyCoin is open to anyone and only activates the coin and feed the owner
// already proposed, so this needs no extra rights; it only saves someone a manual click.
const SUBS = process.env.MODEL_SUBS_ADDRESS || '';
const WGHOST = '0xb5e0CFe1B4dB501aC003B740665bf43192cC7853';
const SUBS_ABI = parseAbi([
  'function pendingCoins(address) view returns (address feed, uint32 maxAge, uint64 eta)',
  'function coins(address) view returns (address feed, uint32 maxAge, uint8 decimals, uint8 feedDecimals, bool active)',
  'function applyCoin(address)',
]);
let wghostDone = false;
async function maybeApplyWGhost() {
  if (wghostDone || !wallet || !/^0x[0-9a-fA-F]{40}$/.test(SUBS)) return;
  try {
    const [[, , , , active], [feed, , eta]] = await Promise.all([
      pub.readContract({ address: SUBS, abi: SUBS_ABI, functionName: 'coins', args: [WGHOST] }),
      pub.readContract({ address: SUBS, abi: SUBS_ABI, functionName: 'pendingCoins', args: [WGHOST] }),
    ]);
    if (active || eta === BigInt(0)) { wghostDone = true; return log(active ? 'wGHOST is active on ModelSubscriptions' : 'no wGHOST proposal pending'); }
    if (FEED && feed.toLowerCase() !== FEED.toLowerCase()) { wghostDone = true; return log(`pending wGHOST feed ${feed} is not ours (${FEED}); not applying`); }
    const chainNow = Number((await pub.getBlock()).timestamp);
    if (chainNow < Number(eta) + 60) return;
    const hash = await wallet.writeContract({ address: SUBS, abi: SUBS_ABI, functionName: 'applyCoin', args: [WGHOST] });
    const rc = await pub.waitForTransactionReceipt({ hash });
    log(`applyCoin(wGHOST) tx ${hash} ${rc.status}`);
    if (rc.status === 'success') wghostDone = true;
  } catch (e) { log('applyCoin(wGHOST) failed:', e.shortMessage || e.message); }
}

async function poll() {
  if (!SECRET) return;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/subscriptions/ghost/poll`, {
      method: 'POST', headers: { 'x-oracle-secret': SECRET }, signal: AbortSignal.timeout(60_000),
    });
    const b = await r.json().catch(() => ({}));
    if (b.paid || b.errors) log('invoices:', JSON.stringify(b));
  } catch (e) { log('invoice poll failed:', e.message); }
}

log(`ghost worker up; feed ${FEED || '(none)'}; reporter ${account?.address ?? '(no key, not posting)'}`);
await sample();
await maybePost();
await maybeApplyWGhost();
setInterval(poll, 60_000);
setInterval(sample, 600_000);
setInterval(maybePost, 600_000);
setInterval(maybeApplyWGhost, 600_000);
