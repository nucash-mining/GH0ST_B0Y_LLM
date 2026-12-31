/**
 * GhostHub (WATTx-compute-contracts): accounts, messaging keys and host stakes, linked between chains
 * over LayerZero. It has the same address on every chain. Empty until the address is set.
 */
const a = process.env.NEXT_PUBLIC_HUB_ADDRESS ?? '';
export const HUB_ADDRESS = (/^0x[0-9a-fA-F]{40}$/.test(a) ? a : undefined) as `0x${string}` | undefined;
