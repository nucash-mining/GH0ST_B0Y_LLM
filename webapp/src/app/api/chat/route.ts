import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { activePlanModels, chatAccount } from '@/lib/chat-account';
import { resolveModelName } from '@/lib/model-availability';
import { priceUsage } from '@/lib/billing';
import { spendableCredits } from '@/lib/charge';
import { readJson } from '@/lib/guard';
import { overLimit } from '@/lib/network-limits';
import { hostKey, inputTokensOf, MAX_SEALED_B64, ORACLE_HOST, pickHost, runOnOracle, sealFor, sweepJobs } from '@/lib/sealed-jobs';
import { wakeHost } from '@/lib/job-wait';
import { cleanTurns, isPubKey, MAX_MEMORY_CHARS } from '@/lib/wattx-seal';

export const runtime = 'nodejs';

const RESERVED_OUTPUT_TOKENS = 512;   // affordability check before the job is queued
const MAX_OPEN_JOBS = 2;              // per user
const MODEL = /^[\w.:\/-]{1,80}$/;

/**
 * POST /api/chat — text only, no files.
 *
 * { sealed, clientPub, hostId, hostPub, model, private? }
 *     The browser asked /api/chat/host who will run this message and encrypted it to that host.
 *
 * { messages, model?, memory?, private?, ownNodeOnly? }
 *     Older clients that can't encrypt. The oracle encrypts for them at once and stores no plaintext.
 *
 * Answers { queued: true, jobId }. The reply is collected from /api/chat/poll.
 */
export async function POST(req: NextRequest) {
  const who = await chatAccount(req, 'chat', 20);
  if (who.error) return who.error;
  const { userId } = who;
  const read = await readJson(req, MAX_SEALED_B64 + 2_000);
  if ('error' in read) return read.error;
  const { body } = read;
  sweepJobs();

  if (await prisma.inferenceJob.count({ where: { userId, audit: false, status: { in: ['pending', 'processing'] } } }) >= MAX_OPEN_JOBS) {
    return Response.json({ error: 'Wait for your last message to finish' }, { status: 429 });
  }

  const id = randomUUID();
  let job: { model: string; hostId: string; hostPub: string; sealed: string; clientPub: string };

  if (typeof body.sealed === 'string') {
    const { sealed, clientPub, hostId, hostPub, model } = body;
    if (sealed.length > MAX_SEALED_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sealed) || !isPubKey(clientPub) || !isPubKey(hostPub)
      || typeof hostId !== 'string' || typeof model !== 'string' || !MODEL.test(model)) {
      return Response.json({ error: 'Invalid encrypted message' }, { status: 400 });
    }
    if (await hostKey(hostId) !== hostPub) return Response.json({ error: 'That host changed. Send the message again.', retry: true }, { status: 409 });
    job = { model, hostId, hostPub, sealed, clientPub };
  } else {
    // Older clients may send 'system' turns. Those are dropped.
    const messages = cleanTurns(Array.isArray(body.messages) ? body.messages.filter(m => (m as { role?: string } | null)?.role !== 'system') : null);
    if (!messages) return Response.json({ error: 'Send text messages only' }, { status: 400 });
    const model = await resolveModelName(typeof body.model === 'string' ? body.model.slice(0, 80) : 'auto', await activePlanModels(userId));
    const host = await pickHost(model, body.ownNodeOnly ? who.operator : null);
    if ('error' in host) return Response.json({ error: host.error }, { status: host.status });
    const memory = typeof body.memory === 'string' ? body.memory.slice(0, MAX_MEMORY_CHARS) : undefined;
    job = { model: host.model, hostId: host.id, hostPub: host.pubKey, ...await sealFor(id, host.pubKey, { model: host.model, messages, memory }) };
  }

  const needed = priceUsage(job.model, inputTokensOf(job.sealed), RESERVED_OUTPUT_TOKENS).credits;
  if ((await spendableCredits(userId, job.model)) < needed) return Response.json({ error: 'Insufficient credits', needed }, { status: 402 });

  const over = await overLimit(userId, who.operator, job.model, job.hostId);
  if (over) return over;

  const account = await prisma.user.findUnique({ where: { id: userId }, select: { privateMode: true } });
  await prisma.inferenceJob.create({
    data: {
      id, userId, model: job.model, messages: [], sealed: job.sealed, clientPub: job.clientPub, hostPub: job.hostPub,
      targetNodeId: job.hostId, private: !!body.private || !!account?.privateMode,
    },
  });
  if (job.hostId === ORACLE_HOST) runOnOracle(id); else wakeHost(job.hostId);
  return Response.json({ queued: true, jobId: id, node: true, model: job.model });
}
