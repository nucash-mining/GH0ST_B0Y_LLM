'use client';

import { getDefaultConfig } from '@rainbow-me/rainbowkit';
import {
  rabbyWallet, metaMaskWallet, rainbowWallet, coinbaseWallet, walletConnectWallet,
  braveWallet, phantomWallet, okxWallet, trustWallet, zerionWallet, frameWallet, oneKeyWallet,
  ledgerWallet, safeWallet, talismanWallet, enkryptWallet, injectedWallet,
} from '@rainbow-me/rainbowkit/wallets';
import { sepolia, mainnet } from 'wagmi/chains';
import { createStorage } from 'wagmi';

const noopStorage = {
  getItem: (_key: string) => null,
  setItem: (_key: string, _value: string) => {},
  removeItem: (_key: string) => {},
};

export const wagmiConfig = getDefaultConfig({
  appName: 'GH0ST_B0Y Oracle',
  projectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? 'ghost-boy-oracle',
  chains: [sepolia, mainnet],
  // Sign-in only needs a signature, so any EVM wallet works. Installed extensions that
  // announce themselves (EIP-6963) are listed automatically; "Browser Wallet" catches the rest.
  wallets: [
    { groupName: 'Popular', wallets: [rabbyWallet, metaMaskWallet, rainbowWallet, coinbaseWallet, walletConnectWallet] },
    {
      groupName: 'More',
      wallets: [braveWallet, phantomWallet, okxWallet, trustWallet, zerionWallet, frameWallet, oneKeyWallet,
        ledgerWallet, safeWallet, talismanWallet, enkryptWallet, injectedWallet],
    },
  ],
  ssr: true,
  storage: createStorage({
    storage: typeof window !== 'undefined' ? window.localStorage : noopStorage,
  }),
});
