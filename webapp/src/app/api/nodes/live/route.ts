import { NextRequest } from 'next/server';
import { getAgentNode } from '@/lib/node-auth';
import { allow, readJson, tooMany } from '@/lib/guard';
import { saveSample } from '@/lib/live-hardware';

/** POST — a host's current GPU, CPU and memory reading. Kept in memory for the live view, never stored. */
export async function POST(req: NextRequest) {
  const node = await getAgentNode(req);
  if (!node) return Response.json({ error: 'Unknown agent token' }, { status: 401 });
  if (!allow(`live:${node.id}`, 30)) return tooMany();
  const read = await readJson(req, 2_000);
  if ('error' in read) return read.error;
  saveSample(node.id, read.body);
  return Response.json({ ok: true });
}
