import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { chatAccount } from '@/lib/chat-account';
import { hostSilent, relayKey, sweepJobs, wipeJob, type Receipt } from '@/lib/sealed-jobs';
import { openReply } from '@/lib/wattx-seal';

export const dynamic = 'force-dynamic';

const idOf = (req: NextRequest) => (req.nextUrl.searchParams.get('jobId') ?? '').slice(0, 64);

/** GET — { status, sealedResult } for the browser to decrypt. The browser then DELETEs the job's content. */
export async function GET(req: NextRequest) {
  const who = await chatAccount(req, 'poll', 90);
  if (who.error) return who.error;
  sweepJobs();
  const job = await prisma.inferenceJob.findFirst({
    where: { id: idOf(req), userId: who.userId, audit: false },
    select: { id: true, status: true, sealedResult: true, tokensUsed: true, model: true, clientPub: true, hostPub: true, usage: true, targetNodeId: true },
  });
  if (!job) return Response.json({ error: 'Job not found' }, { status: 404 });
  const { receipt, ...hardware } = (job.usage ?? {}) as { receipt?: Receipt };
  const out = { status: job.status, tokensUsed: job.tokensUsed, model: job.model, usage: receipt ?? null, hardware: job.usage ? hardware : null };

  // Encrypted here for an older client: open it for that client, then wipe it.
  const relay = relayKey(job.id);
  if (job.status === 'completed' && job.clientPub === relay.pub && job.sealedResult && job.hostPub) {
    const result = await openReply(relay.priv, job.hostPub, job.sealedResult, job.id).then(r => r.content, () => null);
    await wipeJob(job.id, who.userId);
    return Response.json(result === null ? { ...out, status: 'failed' } : { ...out, result });
  }
  const waiting = job.status === 'pending' || job.status === 'processing';
  return Response.json({ ...out, sealedResult: job.sealedResult, hostGone: waiting && await hostSilent(job.targetNodeId) });
}

/** DELETE — delivered or cancelled: erase what the oracle still holds. */
export async function DELETE(req: NextRequest) {
  const who = await chatAccount(req, 'poll', 90);
  if (who.error) return who.error;
  return Response.json({ ok: await wipeJob(idOf(req), who.userId) });
}
