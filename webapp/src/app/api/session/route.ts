import { NextRequest } from 'next/server';
import { authorizeEmail, authorizeWallet } from '@/lib/auth';
import { allow, clientIp, readJson, tooMany } from '@/lib/guard';
import { SignupLimit } from '@/lib/signup';
import { getSession, issueToken } from '@/lib/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/session — who am I (bearer token or cookie). */
export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  return Response.json(session);
}

/**
 * POST /api/session — sign in, returns { token, user }.
 * Body: { provider: 'wallet', walletAddress, signature, message }
 *    or { provider: 'email', email }   (only if ALLOW_EMAIL_LOGIN=true)
 */
export async function POST(req: NextRequest) {
  if (!allow(`signin:${clientIp(req)}`, 15)) return tooMany();
  const read = await readJson(req, 8_000);
  if ('error' in read) return read.error;
  if (Object.values(read.body).some(v => typeof v !== 'string')) return Response.json({ error: 'Invalid request' }, { status: 400 });
  const body = read.body as Record<string, string>;

  const ip = clientIp(req);
  let user;
  try {
    user = body.provider === 'wallet' ? await authorizeWallet(body, ip) : body.provider === 'email' ? await authorizeEmail(body, ip) : null;
  } catch (e) {
    if (!(e instanceof SignupLimit)) throw e;
    return Response.json({ error: e.message }, { status: 429, headers: { 'Retry-After': String(Math.max(60, Math.ceil((e.retryAt - Date.now()) / 1000))) } });
  }

  if (!user) return Response.json({ error: 'Sign-in failed' }, { status: 401 });

  const token = await issueToken(user);
  return Response.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, walletAddress: user.walletAddress },
  });
}
