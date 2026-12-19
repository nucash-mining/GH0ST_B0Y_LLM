import type { NextRequest } from 'next/server';
import { getToken, encode } from 'next-auth/jwt';
import type { AuthUser } from './auth';

/**
 * Session resolution for API routes.
 *
 * Accepts either the NextAuth session cookie (same-origin use) or an
 * `Authorization: Bearer <token>` header (the static GitHub Pages frontend,
 * which talks to this API cross-origin and cannot rely on cookies).
 * Both carry the same NextAuth-encrypted JWT.
 */
export type ApiSession = {
  user: { id: string; name?: string | null; email?: string | null; walletAddress?: string };
};

const TOKEN_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, matches NextAuth default

export async function getSession(req: NextRequest): Promise<ApiSession | null> {
  const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET });
  if (!token?.userId) return null;
  return {
    user: {
      id: token.userId as string,
      name: token.name ?? null,
      email: token.email ?? null,
      walletAddress: token.walletAddress as string | undefined,
    },
  };
}

/** Mint a bearer token with the same claims NextAuth's jwt callback writes. */
export async function issueToken(user: AuthUser): Promise<string> {
  return encode({
    secret: process.env.NEXTAUTH_SECRET!,
    maxAge: TOKEN_MAX_AGE,
    token: {
      sub: user.id,
      userId: user.id,
      name: user.name,
      email: user.email,
      walletAddress: user.walletAddress,
    },
  });
}

/**
 * Admin = signed-in wallet listed in ADMIN_WALLETS (comma-separated).
 * Deliberately NOT email-based: email sign-in has no password/verification.
 */
export function isAdmin(session: ApiSession | null): boolean {
  const wallet = session?.user?.walletAddress?.toLowerCase();
  if (!wallet) return false;
  return (process.env.ADMIN_WALLETS ?? '')
    .split(',')
    .map(a => a.trim().toLowerCase())
    .filter(Boolean)
    .includes(wallet);
}
