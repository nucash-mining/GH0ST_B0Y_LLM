import { NextRequest } from 'next/server';
import { stripe } from '@/lib/stripe';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { PLAN_BY_ID, type Plan } from '@/lib/billing';
import { grantPlanPeriod } from '@/lib/subscriptions';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  // An empty secret would accept a signature anyone can make.
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) return new Response('Card payments are not open', { status: 503 });
  const sig = req.headers.get('stripe-signature');
  if (!sig) return new Response('No signature', { status: 400 });

  let event;
  try {
    const body = await req.text();
    event = stripe.webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Webhook error';
    return new Response(`Webhook Error: ${msg}`, { status: 400 });
  }

  // New plans: every paid invoice (first month and each renewal) grants one period.
  // Ended subscriptions simply stop producing invoices; the paid period runs out on its own.
  if (event.type === 'invoice.paid') {
    const inv = event.data.object as {
      id: string; amount_paid: number; subscription?: string | null;
      subscription_details?: { metadata?: Record<string, string> | null } | null;
    };
    const meta = inv.subscription_details?.metadata ?? {};
    const plan = PLAN_BY_ID[meta.plan as Plan['id']];
    if (plan && meta.userId) {
      await grantPlanPeriod({
        userId: meta.userId, plan, amountUsd: inv.amount_paid / 100, method: 'stripe',
        externalId: inv.id, stripeSubscriptionId: inv.subscription ?? undefined,
      });
    }
    return new Response('OK', { status: 200 });
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as { metadata: Record<string, string>; id: string };
    const { userId, tokens, plan } = session.metadata;
    if (PLAN_BY_ID[plan as Plan['id']]) return new Response('OK', { status: 200 }); // handled by invoice.paid
    const tokenCount = Number(tokens);

    try {
      await prisma.$transaction([
        prisma.tokenBalance.upsert({
          where: { userId },
          create: { userId, balance: tokenCount },
          update: { balance: { increment: tokenCount } },
        }),
        prisma.payment.create({
          data: {
            userId,
            amount: 0,
            currency: 'usd',
            method: 'stripe',
            tokensAdded: tokenCount,
            status: 'completed',
            externalId: session.id, // unique: a retried webhook can't credit twice
          },
        }),
      ]);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return new Response('OK (duplicate)', { status: 200 });
      }
      throw e;
    }
  }

  return new Response('OK', { status: 200 });
}
