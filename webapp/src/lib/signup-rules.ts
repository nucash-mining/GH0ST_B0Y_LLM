/**
 * signup-rules.ts — how many accounts may be opened, and what they start with. Pure, no database.
 *
 * Wallets cost nothing to make, so a wallet alone does not show that somebody is new:
 *   - each internet connection can open PER_ADDRESS accounts in 24 hours
 *   - the whole network gives the starting credits to FREE_PER_DAY new accounts in 24 hours; later
 *     ones still open, with no credits, so nobody can use up the day to keep others out
 */
import { createHmac } from 'node:crypto';

const setting = (name: string, normal: number) => {
  const n = Number(process.env[name] || normal);
  return Number.isInteger(n) && n >= 0 ? n : normal;
};
export const STARTING_CREDITS = setting('STARTING_CREDITS', 1_000);
export const PER_ADDRESS = setting('SIGNUPS_PER_ADDRESS', 3);
export const FREE_PER_DAY = setting('FREE_SIGNUPS_PER_DAY', 50);
export const DAY_MS = 24 * 3600_000;

/** One connection. An IPv6 customer gets a whole block of addresses, so only its first 56 bits count. */
export function connectionOf(ip: string): string {
  const v4 = ip.match(/^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1];
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  const g = full.slice(0, 4).map(x => (parseInt(x, 16) || 0).toString(16).padStart(4, '0'));
  return `${g.slice(0, 3).join(':')}:${(g[3] ?? '0000').slice(0, 2)}00/56`;
}

/** What is stored instead of the address. */
export const connectionKey = (ip: string, secret: string) =>
  `signup:${createHmac('sha256', secret).update(connectionOf(ip)).digest('hex').slice(0, 32)}`;

export function signupsLeft(times: number[], now: number, max = PER_ADDRESS): { recent: number[]; retryAt: number | null } {
  const recent = times.filter(t => t > now - DAY_MS).sort((a, b) => a - b);
  if (recent.length < max) return { recent, retryAt: null };
  return { recent, retryAt: (recent[recent.length - max] ?? now) + DAY_MS };
}
