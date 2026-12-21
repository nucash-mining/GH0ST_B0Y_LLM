'use client';
import { useEffect } from 'react';
import { useAccount } from 'wagmi';
import { useSession, signOut } from '@/lib/client-session';

/**
 * A session (and the subscription it spends) belongs to the wallet that signed in.
 * If the browser wallet switches to a different account, the old session is ended
 * at once, so one wallet can never keep chatting on another wallet's plan.
 * A merely disconnected wallet keeps the session; chat asks to reconnect it.
 */
export function WalletSessionGuard() {
  const { data: session } = useSession();
  const { address, status } = useAccount();
  const sessionWallet = session?.user.walletAddress?.toLowerCase();

  useEffect(() => {
    if (status !== 'connected' || !address || !sessionWallet) return;
    if (address.toLowerCase() !== sessionWallet) signOut();
  }, [status, address, sessionWallet]);

  return null;
}

/** True when the connected browser wallet is the one this session signed in with. */
export function useWalletLock() {
  const { data: session } = useSession();
  const { address, status } = useAccount();
  const sessionWallet = session?.user.walletAddress?.toLowerCase() ?? null;
  const connected = status === 'connected' && !!address;
  return {
    sessionWallet,
    matches: connected && !!sessionWallet && address!.toLowerCase() === sessionWallet,
    reconnecting: status === 'reconnecting' || status === 'connecting',
  };
}
