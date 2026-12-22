'use client';

import { getDefaultConfig } from '@rainbow-me/rainbowkit';
import {
  rainbowWallet, coinbaseWallet, walletConnectWallet, trustWallet, injectedWallet,
} from '@rainbow-me/rainbowkit/wallets';
import { SUPPORTED_CHAINS } from './registry';
import { createStorage } from 'wagmi';

const noopStorage = {
  getItem: (_key: string) => null,
  setItem: (_key: string, _value: string) => {},
  removeItem: (_key: string) => {},
};

// WalletConnect (QR / mobile wallets) only works with a real project ID from cloud.reown.com.
const HAS_WC_PROJECT = /^[0-9a-f]{32}$/.test(process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || '');

export const wagmiConfig = getDefaultConfig({
  appName: 'GH0ST_B0Y Oracle',
  // `||` not `??`: CI passes an empty string when the repo variable is unset, and an empty id crashes the app.
  projectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || 'ghost-boy-oracle',
  chains: SUPPORTED_CHAINS,
  // Installed extensions announce themselves (EIP-6963) and RainbowKit lists each one with
  // its OWN provider, so MetaMask and Rabby both work when both are installed. The
  // hard-coded MetaMask/Rabby entries are left out on purpose: they find their extension by
  // flags on window.ethereum, which Rabby and MetaMask both claim. When those entries miss,
  // they silently fall back to WalletConnect, which needs a real project ID.
  // "Browser Wallet" covers extensions that don't announce themselves.
  wallets: [
    { groupName: 'Installed', wallets: [injectedWallet] },
    ...(HAS_WC_PROJECT ? [{ groupName: 'Mobile', wallets: [walletConnectWallet, rainbowWallet, trustWallet, coinbaseWallet] }] : []),
  ],
  ssr: true,
  storage: createStorage({
    storage: typeof window !== 'undefined' ? window.localStorage : noopStorage,
  }),
});
