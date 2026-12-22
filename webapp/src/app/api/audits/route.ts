import { prisma } from '@/lib/prisma';
import { AUDIT_ENFORCE } from '@/lib/model-audit';

// Public model-verification results: which hosts passed an audit for which model, and how well.
export async function GET() {
  const [rows, recent] = await Promise.all([
    prisma.nodeModelVerification.findMany({ orderBy: { checkedAt: 'desc' }, take: 200 }),
    prisma.modelAudit.findMany({
      where: { status: { not: 'running' } }, orderBy: { createdAt: 'desc' }, take: 50,
      select: { nodeId: true, model: true, status: true, agreed: true, total: true, score: true, createdAt: true, finishedAt: true },
    }),
  ]);
  const names = Object.fromEntries((await prisma.node.findMany({
    where: { id: { in: [...new Set(rows.map(r => r.nodeId))] } }, select: { id: true, name: true },
  })).map(n => [n.id, n.name]));
  return Response.json({
    enforced: AUDIT_ENFORCE,
    method: 'next-word probes against the oracle reference copy of each model',
    verifications: rows.map(r => ({ ...r, nodeName: names[r.nodeId] ?? null })),
    recentAudits: recent,
  });
}
