import { NextAuthOptions } from 'next-auth';
import { PrismaAdapter } from '@auth/prisma-adapter';
import CredentialsProvider from 'next-auth/providers/credentials';
import { prisma } from './prisma';
import { shared } from './guard';

export type AuthUser = { id: string; name: string | null; email: string | null; walletAddress?: string };

/** Sign-in messages older than this are rejected (replay protection). */
const MAX_MESSAGE_AGE_MS = 10 * 60 * 1000;

const allowedSites = () => [process.env.NEXTAUTH_URL, process.env.FRONTEND_URL, ...(process.env.CORS_ORIGINS ?? '').split(',')]
  .map(o => o?.trim().replace(/\/$/, '')).filter(Boolean) as string[];

export async function authorizeWallet(
  credentials?: { walletAddress?: string; signature?: string; message?: string },
): Promise<AuthUser | null> {
  if (!credentials?.walletAddress || !credentials.signature || !credentials.message) return null;

  // Message must name this address and carry a recent timestamp.
  const msg = credentials.message;
  const addrLine = msg.match(/Address:\s*(0x[0-9a-fA-F]{40})/);
  const tsLine = msg.match(/Timestamp:\s*(\d+)/);
  if (!addrLine || addrLine[1].toLowerCase() !== credentials.walletAddress.toLowerCase()) return null;
  if (!tsLine || Math.abs(Date.now() - Number(tsLine[1])) > MAX_MESSAGE_AGE_MS) return null;

  // Signed for another site? A phishing page can relay a signature, but not with our address in it.
  const site = msg.match(/^Site:\s*(\S+)$/m)?.[1];
  if (site && !allowedSites().includes(site)) return null;
  // Each signature signs in once.
  const used = shared('usedSignatures', () => new Map<string, number>());
  for (const [k, at] of used) if (Date.now() - at > 2 * MAX_MESSAGE_AGE_MS) used.delete(k);
  const sigId = msg.trim();
  if (used.has(sigId)) return null;

  const { verifyMessage } = await import('viem');
  try {
    const valid = await verifyMessage({
      address: credentials.walletAddress as `0x${string}`,
      message: msg,
      signature: credentials.signature as `0x${string}`,
    });
    if (!valid) return null;
    if (used.has(sigId)) return null;
    used.set(sigId, Date.now());
  } catch {
    return null;
  }

  const addr = credentials.walletAddress.toLowerCase();
  let user = await prisma.user.findFirst({ where: { walletAddress: addr } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        walletAddress: addr,
        name: `${addr.slice(0, 6)}...${addr.slice(-4)}`,
        tokenBalance: { create: { balance: 10_000 } },
      },
    });
  }
  return { id: user.id, name: user.name, email: user.email, walletAddress: addr };
}

/**
 * Email sign-in has NO password or email verification: anyone who types an
 * address gets that account. Disabled unless ALLOW_EMAIL_LOGIN=true.
 */
export async function authorizeEmail(credentials?: { email?: string }): Promise<AuthUser | null> {
  if (process.env.ALLOW_EMAIL_LOGIN !== 'true') return null;
  if (!credentials?.email) return null;

  let user = await prisma.user.findUnique({ where: { email: credentials.email } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        email: credentials.email,
        name: credentials.email.split('@')[0],
        tokenBalance: { create: { balance: 10_000 } },
      },
    });
  }
  return { id: user.id, name: user.name, email: user.email };
}

export const authOptions: NextAuthOptions = {
  adapter: PrismaAdapter(prisma) as NextAuthOptions['adapter'],
  session: { strategy: 'jwt' },
  pages: { signIn: '/auth/signin' },
  providers: [
    CredentialsProvider({
      id: 'wallet',
      name: 'Wallet',
      credentials: {
        walletAddress: { label: 'Wallet Address', type: 'text' },
        signature: { label: 'Signature', type: 'text' },
        message: { label: 'Message', type: 'text' },
      },
      authorize: (credentials) => authorizeWallet(credentials),
    }),
    CredentialsProvider({
      id: 'email',
      name: 'Email',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      authorize: (credentials) => authorizeEmail(credentials),
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.userId = user.id;
        token.walletAddress = (user as { walletAddress?: string }).walletAddress;
      }
      return token;
    },
    async session({ session, token }) {
      if (token) {
        session.user.id = token.userId as string;
        session.user.walletAddress = token.walletAddress as string | undefined;
      }
      return session;
    },
  },
};

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
      walletAddress?: string;
    };
  }
}
