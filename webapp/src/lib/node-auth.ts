import type { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { prisma } from './prisma';

/**
 * Resolve the node calling an agent endpoint from `Authorization: Bearer <agentToken>`.
 *
 * Only the secret agentToken is accepted. The node `id` used to work too, but ids are
 * public (/api/nodes/list), so anyone could impersonate a node: take users' jobs,
 * return forged results and collect its earnings.
 */
export async function getAgentNode(req: NextRequest) {
  const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  return prisma.node.findUnique({ where: { agentToken: token } });
}

export function newAgentToken(): string {
  return randomUUID();
}
