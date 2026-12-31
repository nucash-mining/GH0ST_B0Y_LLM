/**
 * ComputeRegistry location. Deployed through the CREATE2 deterministic deployer
 * (0x4e59b448…4956C), so it has the same address on every EVM chain it's deployed to;
 * the chain the site uses is NEXT_PUBLIC_REGISTRY_CHAIN_ID (default Altcoinchain).
 */
import { defineChain, type Chain } from 'viem';
import { mainnet, polygon, sepolia } from 'viem/chains';

export const altcoinchain = defineChain({
  id: 2330,
  name: 'Altcoinchain',
  nativeCurrency: { name: 'Altcoin', symbol: 'ALT', decimals: 18 },
  rpcUrls: { default: { http: ['https://alt-rpc.wattxchange.app'] } },
  blockExplorers: { default: { name: 'ALTScan', url: 'https://alt-exp.wattxchange.app' } },
});

export const SUPPORTED_CHAINS = [altcoinchain, polygon, sepolia, mainnet] as const;

/** Chains the site offers for accounts and chat. More are added here once the contracts are on them. */
export const ACCOUNT_CHAINS = [altcoinchain, polygon, sepolia] as const;
export type AccountChainId = (typeof ACCOUNT_CHAINS)[number]['id'];
export const chainById = (id: number): Chain => SUPPORTED_CHAINS.find(c => c.id === id) ?? altcoinchain;
export const addressOn = (chain: Chain, a: string) => `${chain.blockExplorers?.default.url ?? ''}/address/${a}`;

export const REGISTRY_ADDRESS = (process.env.NEXT_PUBLIC_REGISTRY_ADDRESS
  ?? '0x74787283EDaE16F3521A13e27be1ea0201638741') as `0x${string}`;

const chainId = Number(process.env.NEXT_PUBLIC_REGISTRY_CHAIN_ID ?? altcoinchain.id);
export const REGISTRY_CHAIN: Chain = SUPPORTED_CHAINS.find(c => c.id === chainId) ?? altcoinchain;

export const STAKE_SYMBOL = REGISTRY_CHAIN.nativeCurrency.symbol;
export const MIN_STAKE = '0.01'; // ComputeRegistry.MIN_STAKE, in the chain's native coin

const explorer = REGISTRY_CHAIN.blockExplorers?.default.url ?? '';
export const explorerAddress = (a: string) => `${explorer}/address/${a}`;
export const explorerTx = (h: string) => `${explorer}/tx/${h}`;

/** Server-side RPC for the registry chain (env override, else the chain's public RPC). */
export const REGISTRY_RPC_URL = process.env.REGISTRY_RPC_URL ?? REGISTRY_CHAIN.rpcUrls.default.http[0];
