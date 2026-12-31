import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { stripe, PLANS, type PlanKey } from '@/lib/stripe';
import { PLAN_BY_ID, MODEL_TIERS, planCredits, type Plan } from '@/lib/billing';

const tierName = (p: Plan) => MODEL_TIERS.find(t => t.id === p.upTo)!.label;

export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }
  if (!process.env.STRIPE_SECRET_KEY) return Response.json({ error: 'Card payments are coming soon' }, { status: 503 });
  // Plans belong to a wallet (chat only runs for wallet sessions), so card payments do too.
  if (!session.user.walletAddress) {
    return Response.json({ error: 'Sign in with your wallet to buy a plan: it is locked to that wallet' }, { status: 403 });
  }

  const { plan } = await req.json() as { plan: string };
  // Where the user lands after checkout: the static frontend when split-hosted.
  const frontend = process.env.FRONTEND_URL ?? process.env.NEXTAUTH_URL ?? 'http://localhost:3000';

  // New plans (lib/billing.ts): monthly Stripe subscription; each paid invoice grants a period.
  const sub = PLAN_BY_ID[plan as Plan['id']];
  if (sub) {
    const meta = { userId: session.user.id, plan: sub.id };
    const checkout = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: Math.round(sub.priceUsd * 100),
          recurring: { interval: 'month' },
          product_data: {
            name: `GH0ST_B0Y ${sub.name}`,
            description: `$${sub.includedUsd.toFixed(2)} of usage (${planCredits(sub).toLocaleString()} credits) per month, models up to ${tierName(sub)}`,
          },
        },
        quantity: 1,
      }],
      metadata: meta,
      subscription_data: { metadata: meta },
      success_url: `${frontend}/account?payment=success`,
      cancel_url: `${frontend}/pricing`,
    });
    return Response.json({ url: checkout.url });
  }

  const planConfig = PLANS[plan as PlanKey];
  if (!planConfig) {
    return new Response(JSON.stringify({ error: 'Invalid plan' }), { status: 400 });
  }

  const baseUrl = frontend;

  const checkoutSession = await stripe.checkout.sessions.create({
    // Legacy packs are one-time: they were never credited on renewal.
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: [
      {
        price_data: {
          currency: 'usd',
          unit_amount: planConfig.price * 100,
          product_data: {
            name: `GH0ST_B0Y ${planConfig.name}`,
            description: `${planConfig.tokens.toLocaleString()} tokens`,
          },
        },
        quantity: 1,
      },
    ],
    metadata: {
      userId: session.user.id,
      plan,
      tokens: planConfig.tokens.toString(),
    },
    success_url: `${baseUrl}/account?payment=success`,
    cancel_url: `${baseUrl}/pricing`,
  });

  return Response.json({ url: checkoutSession.url });
}
