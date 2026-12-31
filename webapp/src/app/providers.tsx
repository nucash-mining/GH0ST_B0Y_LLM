'use client';
import { SessionProvider } from '@/lib/client-session';
import { WagmiProvider } from 'wagmi';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RainbowKitProvider, darkTheme } from '@rainbow-me/rainbowkit';
import '@rainbow-me/rainbowkit/styles.css';
import { wagmiConfig } from '@/lib/wagmi-config';
import { useState } from 'react';
import { VaultProvider } from '@/lib/vault-context';
import { AccountChainProvider } from '@/lib/account-chain';
import { WalletSessionGuard } from '@/components/auth/WalletSessionGuard';
export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <SessionProvider>
      <WagmiProvider config={wagmiConfig}>
        <QueryClientProvider client={queryClient}>
          <RainbowKitProvider
            theme={darkTheme({
              accentColor: '#00f5ff',
              accentColorForeground: '#050508',
              borderRadius: 'medium',
              fontStack: 'system',
            })}
          >
            <WalletSessionGuard />
            <AccountChainProvider><VaultProvider>{children}</VaultProvider></AccountChainProvider>
          </RainbowKitProvider>
        </QueryClientProvider>
      </WagmiProvider>
    </SessionProvider>
  );
}
