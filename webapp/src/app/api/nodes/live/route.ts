import { NextRequest } from 'next/server';
import { getAgentNode } from '@/lib/node-auth';
import { allow, readJson, tooMany } from '@/lib/guard';
import { endPing, startPing } from '@/lib/host-speed';
import { saveSample } from '@/lib/live-hardware';

/** POST — a host's current GPU, CPU and memory reading. Kept in memory for the live view, never stored. */
export async function POST(req: NextRequest) {
  const node = await getAgentNode(req);
  if (!node) return Response.json({ error: 'Unknown agent token' }, { status: 401 });
  if (!allow(`live:${node.id}`, 30)) return tooMany();
  const read = await readJson(req, 2_000);
  if ('error' in read) return read.error;
  // { pong } answers the code sent with the last reading: the time in between is the host's ping.
  if ('pong' in read.body) return Response.json({ ok: endPing(node.id, read.body.pong) });
  saveSample(node.id, read.body);
  return Response.json({ ok: true, ping: startPing(node.id) });
}
