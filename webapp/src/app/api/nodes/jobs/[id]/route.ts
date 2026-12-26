import { getAgentNode } from '@/lib/node-auth';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { billableOutputTokens, estimateTokens } from '@/lib/billing';
import { chargeUsage } from '@/lib/charge';

// Agent submits completed job result
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = req.headers.get('authorization')?.replace('Bearer ', '').trim();
  if (!auth) return Response.json({ error: 'Missing token' }, { status: 401 });

  const node = await getAgentNode(req);

  if (!node) return Response.json({ error: 'Node not found' }, { status: 404 });

  const job = await prisma.inferenceJob.findUnique({ where: { id } });
  if (!job) return Response.json({ error: 'Job not found' }, { status: 404 });
  if (job.nodeId !== node.id) return Response.json({ error: 'Not your job' }, { status: 403 });

  if (job.status !== 'processing') return Response.json({ error: 'Job already finished' }, { status: 409 });

  const { result, failed } = await req.json();
  const messages = Array.isArray(job.messages) ? (job.messages as { content?: string }[]) : [];
  const inputTokens = messages.reduce((a, m) => a + estimateTokens(m?.content ?? ''), 0);
  const outputTokens = result
    ? billableOutputTokens(String(result), job.claimedAt ? Date.now() - job.claimedAt.getTime() : 0) : 0;
  const tokensUsed = result ? inputTokens + outputTokens : 0;

  await prisma.inferenceJob.update({
    where: { id },
    data: {
      status: failed ? 'failed' : 'completed',
      result: result ?? null,
      tokensUsed,
      completedAt: new Date(),
    },
  });

  // Audit probes: scored by lib/model-audit.ts; never billed, paid or recorded on-chain.
  if (!failed && tokensUsed > 0 && !job.audit) {
    await chargeUsage({ userId: job.userId, model: job.model, inputTokens, outputTokens, nodeId: node.id, private: job.private, jobId: job.id, via: 'queue' });
  }

  return Response.json({ ok: true, tokensUsed });
}
