import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { streamChat } from '@/lib/ollama';
import { prisma } from '@/lib/prisma';
import { resolveOllamaUrl } from '@/lib/node-router';
import { isDirectlyReachable } from '@/lib/host-reach';
import { resolveModelName } from '@/lib/model-availability';
import { allocationCanRun, fitsFor } from '@/lib/model-ladder';
import { nodeAllocation } from '@/lib/market';
import { billableOutputTokens, estimateTokens, priceUsage } from '@/lib/billing';
import { computersOf, operatorOf } from '@/lib/operator';
import { chargeUsage, spendableCredits } from '@/lib/charge';

export const runtime = 'nodejs';

type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

const MAX_MEMORY_CHARS = 32_000;      // GH0ST.MD cap (~8k tokens)
const RESERVED_OUTPUT_TOKENS = 512;   // affordability check before streaming
const HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * POST /api/chat
 * {
 *   messages: Msg[], model?: string,
 *   memory?: string,        // GH0ST.MD from the user's vault — sent as context, billed as input, never stored
 *   private?: boolean,      // keep no content on the oracle (queued jobs are wiped once delivered)
 *   ownNodeOnly?: boolean,  // only run on a node this account operates
 * }
 */
export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // Chat spends a subscription that belongs to a wallet: wallet-less sessions can't chat.
  if (!session.user.walletAddress) {
    return Response.json({ error: 'Chat is tied to your wallet: sign in with your wallet to use your plan' }, { status: 403 });
  }
  const userId = session.user.id;

  const body = await req.json().catch(() => null);
  const rawMessages: Msg[] = Array.isArray(body?.messages) ? body.messages : [];
  if (!rawMessages.length) return Response.json({ error: 'No messages provided' }, { status: 400 });

  // "auto" (or nothing) = the best model the online hardware can run smoothly right now
  // Plan subscribers on "auto" stay on a model their plan covers.
  const now = new Date();
  const plans = await prisma.modelPlan.findMany({
    where: { userId, activeUntil: { gt: now }, periodEnd: { gt: now }, creditsRemaining: { gt: 0 } },
    select: { model: true },
  }).catch(() => [] as { model: string }[]);
  let model: string = await resolveModelName(body.model, plans.map(p => p.model));
  // Account-level private mode overrides the per-request flag.
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { privateMode: true } });
  const isPrivate = !!body.private || !!account?.privateMode;
  const ownNodeOnly = !!body.ownNodeOnly;

  const messages: Msg[] = rawMessages
    .filter(m => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role))
    .map(m => ({ role: m.role, content: m.content }));

  // GH0ST.MD works like CLAUDE.md: persistent instructions prepended to every request.
  const memory = typeof body.memory === 'string' ? body.memory.slice(0, MAX_MEMORY_CHARS).trim() : '';
  if (memory) {
    messages.unshift({ role: 'system', content: `GH0ST.MD — the user's persistent instructions and memory:\n\n${memory}` });
  }

  const inputTokens = messages.reduce((a, m) => a + estimateTokens(m.content), 0);
  const needed = priceUsage(model, inputTokens, RESERVED_OUTPUT_TOKENS).credits;
  if ((await spendableCredits(userId, model)) < needed) {
    return Response.json({ error: 'Insufficient credits', needed }, { status: 402 });
  }

  // ── routing ──────────────────────────────────────────────────────────────
  let ollamaUrl: string | null = null;
  let nodeId: string | null = null;

  if (ownNodeOnly) {
    // Of your computers, the most recently seen one that has the model you asked for.
    const operatorEmail = operatorOf(session.user);
    const mine = operatorEmail ? await computersOf(operatorEmail) : [];
    const online = mine.filter(n => n.lastHeartbeat && n.lastHeartbeat.getTime() > Date.now() - HEARTBEAT_TIMEOUT_MS);
    const own = online.find(n => n.modelsLoaded.includes(model)) ?? online[0] ?? mine[0] ?? null;
    if (!own) {
      return Response.json({ error: 'Own-node mode: this account has no registered node' }, { status: 409 });
    }
    const live = own.lastHeartbeat && own.lastHeartbeat.getTime() > Date.now() - HEARTBEAT_TIMEOUT_MS;
    // auto on your own node = the best model it has loaded that fits what it shares
    if (!body.model || body.model === 'auto') {
      const alloc = nodeAllocation(own);
      const loaded = fitsFor({ vramGb: alloc.vram, ramGb: alloc.ram, threads: alloc.cpu })
        .map(f => f.model.id).find(id => own.modelsLoaded.some(m => m === id || m.startsWith(`${id}-`)));
      if (loaded) model = loaded;
      else if (own.modelsLoaded[0] && allocationCanRun(alloc, own.modelsLoaded[0])) model = own.modelsLoaded[0];
    }
    if (live && isDirectlyReachable(own.ollamaUrl)) {
      ollamaUrl = own.ollamaUrl;
      nodeId = own.id;
    } else {
      // Queue it for the user's own agent only.
      const job = await prisma.inferenceJob.create({
        data: { userId, messages, model, private: isPrivate, targetNodeId: own.id },
      });
      return Response.json({ queued: true, jobId: job.id, ownNode: true });
    }
  } else {
    const r = await resolveOllamaUrl(model);
    if (r.pull && r.nodeId) {
      // Host behind NAT / loopback-only: hand the job to that host's agent to pull.
      const job = await prisma.inferenceJob.create({
        data: { userId, messages, model: r.model, private: isPrivate, targetNodeId: r.nodeId },
      });
      return Response.json({ queued: true, jobId: job.id, node: true });
    }
    nodeId = r.nodeId;
    if (nodeId !== null || process.env.OLLAMA_URL) {
      ollamaUrl = r.url;
      model = r.model; // may be a smaller fallback; that's what runs and what's billed
    }
  }

  if (!ollamaUrl) {
    const job = await prisma.inferenceJob.create({
      data: { userId, messages, model, private: isPrivate },
    });
    return Response.json({ queued: true, jobId: job.id });
  }

  // ── stream ───────────────────────────────────────────────────────────────
  const encoder = new TextEncoder();
  let fullResponse = '';
  const url = ollamaUrl;

  const stream = new ReadableStream({
    async start(controller) {
      const startedAt = Date.now();
      try {
        for await (const token of streamChat(messages, model, url)) {
          fullResponse += token;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ token })}\n\n`));
        }

        const charge = await chargeUsage({
          userId,
          model,
          inputTokens,
          outputTokens: billableOutputTokens(fullResponse, Date.now() - startedAt),
          nodeId,
          private: isPrivate,
        });

        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          done: true,
          model,
          tokensUsed: charge.inputTokens + charge.outputTokens,
          usage: {
            inputTokens: charge.inputTokens,
            outputTokens: charge.outputTokens,
            credits: charge.credits,
            costUsd: charge.costUsd,
            paidBy: charge.paidBy,
          },
        })}\n\n`));
        controller.close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Stream error';
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: msg })}\n\n`));
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}
