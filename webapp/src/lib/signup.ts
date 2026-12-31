/** signup.ts — opens accounts, within the limits in signup-rules.ts. */
import type { User } from '@prisma/client';
import { prisma } from './prisma';
import { connectionKey, DAY_MS, FREE_PER_DAY, signupsLeft, STARTING_CREDITS } from './signup-rules';

export class SignupLimit extends Error {
  constructor(public retryAt: number) {
    const hours = Math.max(1, Math.ceil((retryAt - Date.now()) / 3600_000));
    super(`Too many new accounts from this internet connection today. Try again in about ${hours} hour${hours === 1 ? '' : 's'}, or sign in with a wallet that already has an account.`);
  }
}

type Who = { walletAddress: string; name: string } | { email: string; name: string };

/** The account for `who`, opened if there is none. Throws SignupLimit when this connection opened too many. */
export async function openAccount(who: Who, ip: string): Promise<User> {
  const where = 'walletAddress' in who ? { walletAddress: who.walletAddress } : { email: who.email };
  const found = await prisma.user.findUnique({ where });
  if (found) return found;

  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error('NEXTAUTH_SECRET is not set');
  const key = connectionKey(ip, secret);
  return prisma.$transaction(async tx => {
    // One new account at a time, so requests sent together can't all pass the check.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(7203301)`;
    const again = await tx.user.findUnique({ where });
    if (again) return again;

    const now = Date.now(), dayAgo = new Date(now - DAY_MS);
    await tx.oracleState.deleteMany({ where: { key: { startsWith: 'signup:' }, updatedAt: { lt: dayAgo } } });
    const row = await tx.oracleState.findUnique({ where: { key } });
    const { recent, retryAt } = signupsLeft(row ? JSON.parse(row.value) : [], now);
    if (retryAt) throw new SignupLimit(retryAt);

    const today = await tx.user.count({ where: { createdAt: { gte: dayAgo } } });
    const value = JSON.stringify([...recent, now]);
    await tx.oracleState.upsert({ where: { key }, create: { key, value }, update: { value } });
    return tx.user.create({ data: { ...who, tokenBalance: { create: { balance: today < FREE_PER_DAY ? STARTING_CREDITS : 0 } } } });
  });
}
