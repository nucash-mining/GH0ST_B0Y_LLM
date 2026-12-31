import { getAgentNode } from '@/lib/node-auth';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { noteHostContact } from '@/lib/host-online';
import { maybeAudit } from '@/lib/model-audit';
import { allow, tooMany } from '@/lib/guard';
import { sealFor, sweepJobs } from '@/lib/sealed-jobs';
import type { ChatTurn, JobOptions } from '@/lib/wattx-seal';

// An agent polls this for its next job. Chats are encrypted to one host, so a host is only ever
// given jobs addressed to it. A host that answers several chats at once says which model is running
// (?running=): it gets no other model until those are done, so the GPU never swaps models mid-answer.
// Jobs keep their order, so a chat for another model waits for the running ones and no longer.
export async function GET(req: NextRequest) {
  const node = await getAgentNode(req);
  if (!node) return Response.json({ error: 'Unknown agent token' }, { status: 401 });
  if (!allow(`jobs:${node.id}`, 120)) return tooMany();
  sweepJobs();

  const running = req.nextUrl.searchParams.get('running');
  let job = null;
  for (let attempt = 0; attempt < 3 && !job; attempt++) {
    const pick = await prisma.inferenceJob.findFirst({
      where: { status: 'pending', targetNodeId: node.id }, orderBy: { createdAt: 'asc' }, select: { id: true, model: true },
    });
    if (!pick || (running && pick.model !== running)) break;
    const claimed = await prisma.inferenceJob.updateMany({
      where: { id: pick.id, status: 'pending' },
      data: { status: 'processing', nodeId: node.id, claimedAt: new Date() },
    });
    if (claimed.count === 1) job = await prisma.inferenceJob.findUnique({ where: { id: pick.id } });
  }

  noteHostContact(node);
  await prisma.node.update({ where: { id: node.id }, data: { lastHeartbeat: new Date(), status: 'active' } });
  maybeAudit();
  if (!job) return Response.json({ job: null });

  // Model checks are the oracle's own text. They are sealed too, so they look like any other job.
  if (!job.sealed && node.msgPubKey) {
    const s = await sealFor(job.id, node.msgPubKey, { model: job.model, messages: job.messages as ChatTurn[], options: (job.options ?? undefined) as JobOptions | undefined });
    await prisma.inferenceJob.update({ where: { id: job.id }, data: { clientPub: s.clientPub, hostPub: node.msgPubKey } });
    return Response.json({ job: { id: job.id, model: job.model, ...s } });
  }
  if (job.sealed) return Response.json({ job: { id: job.id, model: job.model, sealed: job.sealed, clientPub: job.clientPub } });
  return Response.json({ job: { id: job.id, model: job.model, messages: job.messages, options: job.options ?? undefined } });
}
