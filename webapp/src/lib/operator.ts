/**
 * One operator (an email or a wallet) can run any number of computers. Each computer is its own
 * Node row with its own agent token, so the two never overwrite each other's hardware or uptime.
 */
import type { Node } from '@prisma/client';
import { prisma } from './prisma';
import { newAgentToken } from './node-auth';

export const MAX_COMPUTERS = 50;

/** Who a session is, as stored on Node.operatorEmail. Wallet sign-ins have no email. */
export function operatorOf(user: { email?: string | null; walletAddress?: string | null }): string | null {
  return user.email ?? (user.walletAddress ? `${user.walletAddress}@wallet.ghost` : null);
}

/** This operator's computers, the most recently seen first. */
export async function computersOf(operatorEmail: string): Promise<Node[]> {
  return prisma.node.findMany({
    where: { operatorEmail },
    orderBy: [{ lastHeartbeat: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
  });
}

/** Older rows may have no agent token yet; the owner gets one the first time they look. */
export async function withToken(node: Node): Promise<Node> {
  if (node.agentToken) return node;
  return prisma.node.update({ where: { id: node.id }, data: { agentToken: newAgentToken() } });
}

/** `rig`, then `rig 2`, `rig 3`, so an operator can tell their computers apart. */
export function freeName(wanted: string, taken: string[]): string {
  if (!taken.includes(wanted)) return wanted;
  for (let i = 2; ; i++) if (!taken.includes(`${wanted} ${i}`)) return `${wanted} ${i}`;
}
