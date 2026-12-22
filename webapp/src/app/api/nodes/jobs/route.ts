import { getAgentNode } from '@/lib/node-auth';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { nodeAllocation } from '@/lib/market';
import { allocationCanRun } from '@/lib/model-ladder';
import { noteHostContact } from '@/lib/host-online';
import { mayServe, maybeAudit } from '@/lib/model-audit';

// Agent polls this to claim a pending job
export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization')?.replace('Bearer ', '').trim();
  if (!auth) return Response.json({ error: 'Missing token' }, { status: 401 });

  const node = await getAgentNode(req);

  if (!node) return Response.json({ error: 'Node not found' }, { status: 404 });

  // Claim the oldest pending job this node may run. The conditional update makes the
  // claim atomic: if another node grabbed it first, count is 0 and we try the next one.
  // Only take jobs whose model runs smoothly on what this operator chose to share
  // (GPU, or CPU-only for small models).
  const alloc = nodeAllocation(node);
  const fits = (model: string) => allocationCanRun(alloc, model);

  let job = null;
  for (let attempt = 0; attempt < 3 && !job; attempt++) {
    const candidates = await prisma.inferenceJob.findMany({
      where: { status: 'pending', OR: [{ targetNodeId: null }, { targetNodeId: node.id }] },
      orderBy: { createdAt: 'asc' },
      select: { id: true, model: true, targetNodeId: true },
      take: 20,
    });
    // A job pinned to this node (own-node mode, or an audit probe) is taken even if over
    // the shared limit. Network jobs only go to models this node passed an audit for.
    let pick: (typeof candidates)[number] | undefined;
    for (const c of candidates) {
      if (c.targetNodeId === node.id || (fits(c.model) && await mayServe(node.id, c.model))) { pick = c; break; }
    }
    if (!pick) break;
    const claimed = await prisma.inferenceJob.updateMany({
      where: { id: pick.id, status: 'pending' },
      data: { status: 'processing', nodeId: node.id, claimedAt: new Date() },
    });
    if (claimed.count === 1) job = await prisma.inferenceJob.findUnique({ where: { id: pick.id } });
  }

  // Update heartbeat while we're here
  noteHostContact(node);
  await prisma.node.update({
    where: { id: node.id },
    data: { lastHeartbeat: new Date(), status: 'active' },
  });

  maybeAudit();
  // Only what the agent needs. In particular, audit probes must look like any other job.
  const out = job ? { id: job.id, model: job.model, messages: job.messages, options: job.options ?? undefined } : null;
  return Response.json({ job: out });
}
