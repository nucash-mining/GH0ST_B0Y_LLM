import { NextRequest } from 'next/server';
import { authorizeEmail, authorizeWallet } from '@/lib/auth';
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
  let body: Record<string, string>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const user =
    body.provider === 'wallet'
      ? await authorizeWallet(body)
      : body.provider === 'email'
        ? await authorizeEmail(body)
        : null;

  if (!user) return Response.json({ error: 'Sign-in failed' }, { status: 401 });

  const token = await issueToken(user);
  return Response.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, walletAddress: user.walletAddress },
  });
}
