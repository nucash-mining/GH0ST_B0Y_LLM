import { getAgentNode } from '@/lib/node-auth';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { cleanNum, readJson } from '@/lib/guard';
import { cleanUsage } from '@/lib/live-hardware';
import { complete, finishSealed, MAX_REPLY_B64, relayKey } from '@/lib/sealed-jobs';
import { openReply } from '@/lib/wattx-seal';

/**
 * An agent hands in a finished job: { sealedResult, usage } or { failed: true }.
 * Only model checks (the oracle's own text) may come back as plain { result }.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const node = await getAgentNode(req);
  if (!node) return Response.json({ error: 'Unknown agent token' }, { status: 401 });
  const read = await readJson(req, MAX_REPLY_B64 + 4_000);
  if ('error' in read) return read.error;
  const { sealedResult, result, failed, usage: rawUsage } = read.body;

  const job = await prisma.inferenceJob.findUnique({ where: { id } });
  if (!job) return Response.json({ error: 'Job not found' }, { status: 404 });
  if (job.nodeId !== node.id) return Response.json({ error: 'Not your job' }, { status: 403 });

  // Closes the job once, even if the same result is sent twice at the same moment.
  const close = async (data: object) => (await prisma.inferenceJob.updateMany({ where: { id, status: 'processing' }, data })).count === 1;
  const done = () => Response.json({ error: 'Job already finished' }, { status: 409 });
  const elapsed = job.claimedAt ? Date.now() - job.claimedAt.getTime() : 0;
  const usage = cleanUsage(rawUsage, node, elapsed);
  const reported = (rawUsage && typeof rawUsage === 'object' ? rawUsage : {}) as Record<string, unknown>;

  if (job.audit) {
    let text: string | null = typeof result === 'string' ? result.slice(0, 20_000) : null;
    if (typeof sealedResult === 'string' && job.hostPub) {
      const k = relayKey(id);
      text = await openReply(k.priv, job.hostPub, sealedResult, id).then(r => r.content, () => null);
    }
    const ok = !failed && text !== null;
    if (!await close({ status: ok ? 'completed' : 'failed', result: ok ? text : null, usage, completedAt: new Date() })) return done();
    return Response.json({ ok: true, tokensUsed: 0 });
  }

  if (failed || typeof sealedResult !== 'string' || sealedResult.length > MAX_REPLY_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sealedResult)) {
    if (!await close({ status: 'failed', sealed: null, clientPub: null, messages: [], completedAt: new Date() })) return done();
    return failed ? Response.json({ ok: true, tokensUsed: 0 }) : Response.json({ error: 'Chat answers must be encrypted' }, { status: 400 });
  }

  if (!await close({ status: 'finishing' })) return done();
  const { tokensUsed, charge } = await finishSealed(job, node.id, sealedResult, elapsed, {
    prompt: cleanNum(reported.promptTokens, 1e7) ?? undefined, output: cleanNum(reported.outputTokens, 1e7) ?? undefined,
  }, usage);
  await complete(id, sealedResult, tokensUsed, charge && {
    credits: charge.credits, costUsd: charge.costUsd, inputTokens: charge.inputTokens, outputTokens: charge.outputTokens, paidBy: charge.paidBy,
  }, usage);
  return Response.json({ ok: true, tokensUsed });
}
