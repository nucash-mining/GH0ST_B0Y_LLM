import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';

export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const jobId = req.nextUrl.searchParams.get('jobId');
  if (!jobId) return Response.json({ error: 'jobId required' }, { status: 400 });

  const job = await prisma.inferenceJob.findFirst({
    where: { id: jobId, userId: session.user.id },
    select: { status: true, result: true, tokensUsed: true, private: true },
  });

  if (!job) return Response.json({ error: 'Job not found' }, { status: 404 });

  // Private jobs: hand the result over once, then erase prompt and answer from the oracle.
  if (job.private && (job.status === 'completed' || job.status === 'failed')) {
    await prisma.inferenceJob.update({
      where: { id: jobId },
      data: { messages: [], result: null },
    });
  }

  return Response.json({ status: job.status, result: job.result, tokensUsed: job.tokensUsed });
}
