import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { prisma } from '@/lib/prisma';
import {
  ghostPayEnabled, createGhostInvoice, checkGhostInvoice, invoiceJson, InvoiceError,
} from '@/lib/ghost-pay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET ?id=… — one of the signed-in user's GHOST invoices, re-checked against the node.
 * GET (no id) — the user's invoices from the last 7 days that aren't settled yet.
 */
export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const id = req.nextUrl.searchParams.get('id');
  if (!id) {
    const rows = await prisma.ghostInvoice.findMany({
      where: { userId: session.user.id, status: { in: ['pending', 'seen', 'underpaid'] }, createdAt: { gt: new Date(Date.now() - 7 * 864e5) } },
      orderBy: { createdAt: 'desc' }, take: 5,
    });
    return Response.json({ invoices: rows.map(invoiceJson) });
  }
  const inv = await prisma.ghostInvoice.findFirst({ where: { id, userId: session.user.id } });
  if (!inv) return Response.json({ error: 'Not found' }, { status: 404 });
  try {
    return Response.json({ invoice: invoiceJson(await checkGhostInvoice(inv)) });
  } catch {
    return Response.json({ invoice: invoiceJson(inv), warning: 'GHOST node unreachable; status may be behind' });
  }
}

/** POST { modelId, months } — a one-time GHOST address and the locked amount for that plan. */
export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (!ghostPayEnabled()) return Response.json({ error: 'GHOST payments are not live yet' }, { status: 503 });
  const { modelId, months } = await req.json().catch(() => ({}));
  try {
    const inv = await createGhostInvoice(session.user.id, Number(modelId), Number(months));
    return Response.json({ invoice: invoiceJson(inv) });
  } catch (err) {
    if (err instanceof InvoiceError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: 'Could not reach the GHOST node, try again shortly' }, { status: 502 });
  }
}
