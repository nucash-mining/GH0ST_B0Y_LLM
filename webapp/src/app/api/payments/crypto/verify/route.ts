import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { verifyEthPayment, ethToTokens, ethPaymentsLive, ethPaymentsOff, paymentBelongsTo } from '@/lib/web3';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';

export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  if (!ethPaymentsLive()) return ethPaymentsOff();

  const { txHash } = await req.json();
  if (!txHash) {
    return new Response(JSON.stringify({ error: 'txHash required' }), { status: 400 });
  }

  const existing = await prisma.payment.findFirst({ where: { txHash } });
  if (existing) {
    return new Response(JSON.stringify({ error: 'Transaction already used' }), { status: 409 });
  }

  let verification;
  try {
    verification = await verifyEthPayment(txHash);
  } catch {
    return new Response(JSON.stringify({ error: 'Failed to verify transaction' }), { status: 400 });
  }

  if (!verification.valid) {
    return new Response(JSON.stringify({ error: 'Invalid transaction' }), { status: 400 });
  }
  if (!paymentBelongsTo(verification.from, session.user.walletAddress)) {
    return Response.json({ error: 'Payment must be sent from the wallet you are signed in with' }, { status: 403 });
  }

  const tokensAdded = ethToTokens(verification.valueEth);
  const ethUsdValue = parseFloat(verification.valueEth) * Number(process.env.ETH_PRICE_USD ?? 3000);

  try {
  await prisma.$transaction([
    prisma.tokenBalance.upsert({
      where: { userId: session.user.id },
      create: { userId: session.user.id, balance: tokensAdded },
      update: { balance: { increment: tokensAdded } },
    }),
    prisma.payment.create({
      data: {
        userId: session.user.id,
        amount: ethUsdValue,
        currency: 'eth',
        method: 'crypto',
        tokensAdded,
        status: 'completed',
        txHash,
      },
    }),
  ]);
  } catch (e) {
    // txHash is unique: a concurrent request already claimed this payment.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return Response.json({ error: 'Transaction already used' }, { status: 409 });
    }
    throw e;
  }

  return Response.json({ tokensAdded, valueEth: verification.valueEth });
}
