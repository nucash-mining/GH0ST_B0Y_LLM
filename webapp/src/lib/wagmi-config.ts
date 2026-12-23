'use client';

import { getDefaultConfig } from '@rainbow-me/rainbowkit';
import {
  rainbowWallet, coinbaseWallet, walletConnectWallet, trustWallet, injectedWallet,
} from '@rainbow-me/rainbowkit/wallets';
import { SUPPORTED_CHAINS } from './registry';
import { createStorage, fallback, http } from 'wagmi';
import { polygon } from 'wagmi/chains';

// viem's built-in Polygon RPC (polygon-rpc.com) now answers 401, so reads on Polygon
// (model-plan quotes, receipts) go through public endpoints that still serve browsers.
const POLYGON_RPCS = (process.env.NEXT_PUBLIC_POLYGON_RPCS || 'https://polygon.drpc.org,https://polygon-bor-rpc.publicnode.com')
  .split(',').map(s => s.trim()).filter(Boolean);
const transports = Object.fromEntries(SUPPORTED_CHAINS.map(c => [c.id, http()])) as Record<(typeof SUPPORTED_CHAINS)[number]['id'], ReturnType<typeof http> | ReturnType<typeof fallback>>;
transports[polygon.id] = fallback(POLYGON_RPCS.map(u => http(u)));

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
  transports,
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
