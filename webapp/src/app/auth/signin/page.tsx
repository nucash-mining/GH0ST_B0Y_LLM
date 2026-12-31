'use client';
import { Suspense, useState } from 'react';
import { signIn } from '@/lib/client-session';

const EMAIL_LOGIN = process.env.NEXT_PUBLIC_ALLOW_EMAIL_LOGIN === 'true';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAccount, useSignMessage } from 'wagmi';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { Button } from '@/components/ui/Button';
import { GlowCard } from '@/components/ui/GlowCard';

function SignInContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // Only paths on this site: '//evil.com' and full addresses fall back to the chat.
  const asked = searchParams.get('callbackUrl') ?? '';
  const callbackUrl = /^\/(?![\/\\])/.test(asked) ? asked : '/chat';
  const { address, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [email, setEmail] = useState('');
  const [loadingWallet, setLoadingWallet] = useState(false);
  const [loadingEmail, setLoadingEmail] = useState(false);
  const [error, setError] = useState('');

  async function signInWithWallet() {
    if (!address) return;
    setLoadingWallet(true);
    setError('');
    try {
      const message = `Sign in to GH0ST_B0Y Oracle\nSite: ${window.location.origin}\nAddress: ${address}\nTimestamp: ${Date.now()}`;
      const signature = await signMessageAsync({ message });
      const result = await signIn('wallet', {
        walletAddress: address,
        signature,
        message,
      });
      if (!result.ok) throw new Error(result.error);
      router.push(callbackUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Wallet sign-in failed');
    } finally {
      setLoadingWallet(false);
    }
  }

  async function signInWithEmail(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setLoadingEmail(true);
    setError('');
    try {
      const result = await signIn('email', { email });
      if (!result.ok) throw new Error(result.error);
      router.push(callbackUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Email sign-in failed');
    } finally {
      setLoadingEmail(false);
    }
  }

  return (
    <div className="min-h-[90vh] flex items-center justify-center px-4">
      <div className="w-full max-w-sm space-y-6">
        <div className="text-center">
          <div className="text-4xl font-mono font-bold text-ghost-cyan mb-2 animate-flicker">
            𝔾ℍ𝟘𝕊𝕋_𝔹𝟘𝕐
          </div>
          <p className="text-ghost-muted font-mono text-sm">Sign in to access the Oracle</p>
        </div>

        {error && (
          <div className="p-3 bg-ghost-red/10 border border-ghost-red/30 rounded-lg text-ghost-red text-xs font-mono">
            {error}
          </div>
        )}

        {/* Wallet sign-in */}
        <GlowCard glow="purple">
          <p className="text-ghost-muted text-xs font-mono mb-4">WALLET (recommended)</p>
          {!isConnected ? (
            <ConnectButton />
          ) : (
            <Button
              className="w-full justify-center"
              onClick={signInWithWallet}
              loading={loadingWallet}
            >
              Sign message with {address?.slice(0, 6)}…{address?.slice(-4)}
            </Button>
          )}
        </GlowCard>

        {/* Email sign-in has no address verification, so it's hidden unless the oracle enables it
            (ALLOW_EMAIL_LOGIN=true there, NEXT_PUBLIC_ALLOW_EMAIL_LOGIN=true here). */}
        {EMAIL_LOGIN && (<>
        <div className="flex items-center gap-3">
          <div className="flex-1 h-px bg-ghost-border" />
          <span className="text-ghost-muted text-xs font-mono">or</span>
          <div className="flex-1 h-px bg-ghost-border" />
        </div>

        <GlowCard glow="cyan">
          <p className="text-ghost-muted text-xs font-mono mb-4">EMAIL</p>
          <form onSubmit={signInWithEmail} className="space-y-3">
            <input
              type="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              placeholder="oracle@example.com"
              className="w-full bg-ghost-darker border border-ghost-border rounded-lg px-4 py-2.5 text-sm font-mono text-ghost-text placeholder:text-ghost-muted focus:border-ghost-cyan outline-none"
            />
            <Button
              type="submit"
              variant="secondary"
              className="w-full justify-center"
              loading={loadingEmail}
            >
              Continue with email
            </Button>
          </form>
        </GlowCard>
        </>)}

        <p className="text-center text-ghost-muted text-xs font-mono">
          New accounts start with 1,000 free credits
        </p>
      </div>
    </div>
  );
}

export default function SignInPage() {
  return (
    <Suspense fallback={<div className="min-h-[90vh] flex items-center justify-center"><span className="text-ghost-cyan font-mono animate-pulse">Loading…</span></div>}>
      <SignInContent />
    </Suspense>
  );
}
