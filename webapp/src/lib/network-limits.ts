/**
 * network-limits.ts — per-user limits and plan places, from the hosts online right now.
 * The rule is in fair-share.ts. Chats on a user's own computers never count and are never limited.
 */
import { prisma } from './prisma';
import { getLiveNodes } from './compute-mesh';
import { computersOf } from './operator';
import { slotsOf } from './host-slots';
import { shareSeconds, windowUse, WINDOW_MS, type Span } from './fair-share';

/** Plans sold per chat the network can answer at once. */
const PLANS_PER_SLOT = Math.max(1, Number(process.env.PLANS_PER_SLOT ?? 10));

async function paidUserIds(userIds?: string[]): Promise<Set<string>> {
  const now = new Date();
  const who = userIds ? { userId: { in: userIds } } : {};
  const [plans, subs] = await Promise.all([
    prisma.modelPlan.findMany({ where: { ...who, activeUntil: { gt: now } }, select: { userId: true } }),
    prisma.subscription.findMany({ where: { ...who, status: 'active', periodEnd: { gt: now } }, select: { userId: true } }),
  ]);
  return new Set([...plans, ...subs].map(r => r.userId));
}

export type UserLimit = { usedSeconds: number; limitSeconds: number; resetAt: string | null; windowHours: number; paid: boolean; blocked: boolean };

/** What `userId` has used of their share for `model`, and what the share is now. */
export async function userLimit(userId: string, operator: string, model: string): Promise<UserLimit> {
  const now = Date.now();
  const since = new Date(now - WINDOW_MS);
  const [hosts, own, jobs] = await Promise.all([
    getLiveNodes(model),
    operator ? computersOf(operator) : [],
    prisma.inferenceJob.findMany({
      where: { audit: false, claimedAt: { not: null }, OR: [{ completedAt: { gte: since } }, { status: { in: ['processing', 'finishing'] } }] },
      select: { userId: true, targetNodeId: true, claimedAt: true, completedAt: true },
    }),
  ]);
  const ownIds = new Set(own.map(n => n.id));
  const active = new Set(jobs.map(j => j.userId)).add(userId);
  const paidIds = await paidUserIds([...active]);
  const paid = [...active].filter(u => paidIds.has(u)).length;
  const isPaid = paidIds.has(userId);
  // With no host online the oracle's own computer answers, one chat at a time.
  const slots = hosts.reduce((s, h) => s + slotsOf(h.id), 0) || 1;
  const limit = shareSeconds({ slots, paid, free: active.size - paid, isPaid });
  const spans: Span[] = jobs.filter(j => j.userId === userId && !(j.targetNodeId && ownIds.has(j.targetNodeId))).map(j => {
    const end = j.completedAt?.getTime() ?? now;
    return { end, seconds: Math.max(0, end - j.claimedAt!.getTime()) / 1000 };
  });
  const { used, resetAt } = windowUse(spans, limit, now);
  return {
    usedSeconds: Math.round(used), limitSeconds: Math.round(limit), resetAt: resetAt ? new Date(resetAt).toISOString() : null,
    windowHours: WINDOW_MS / 3600_000, paid: isPaid, blocked: resetAt !== null,
  };
}

/** The refusal for a user over their share, or null. `hostId` is the computer that would answer. */
export async function overLimit(userId: string, operator: string, model: string, hostId: string): Promise<Response | null> {
  if (operator && (await computersOf(operator)).some(n => n.id === hostId)) return null;
  const l = await userLimit(userId, operator, model);
  if (!l.blocked) return null;
  const minutes = Math.max(1, Math.ceil((Date.parse(l.resetAt!) - Date.now()) / 60_000));
  const wait = minutes < 90 ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${Math.round(minutes / 60)} hours`;
  return Response.json({
    error: `You have used your share of the network for now. You can send again in about ${wait}, sooner if more computers come online.`, limit: l,
  }, { status: 429, headers: { 'Retry-After': String(minutes * 60) } });
}

export type PlanPlaces = { total: number; left: number; open: Record<string, boolean> };

/** Plan places left, and which models have a host online. */
export async function planPlaces(models: string[]): Promise<PlanPlaces> {
  const hosts = await Promise.all(models.map(m => getLiveNodes(m)));
  const slots = new Map(hosts.flat().map(h => [h.id, slotsOf(h.id)]));
  const total = [...slots.values()].reduce((s, n) => s + n, 0) * PLANS_PER_SLOT;
  const now = new Date();
  const [sold, invoices] = await Promise.all([
    prisma.modelPlan.count({ where: { activeUntil: { gt: now } } }),
    prisma.ghostInvoice.count({ where: { OR: [{ status: 'seen' }, { status: 'pending', expiresAt: { gt: now } }] } }),
  ]);
  const left = Math.max(0, total - sold - invoices);
  return { total, left, open: Object.fromEntries(models.map((m, i) => [m, hosts[i].length > 0 && left > 0])) };
}
