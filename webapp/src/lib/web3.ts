import { createPublicClient, http, parseEther, formatEther } from 'viem';
import { sepolia, mainnet } from 'viem/chains';

export const PAYMENT_RECEIVER = process.env.PAYMENT_RECEIVER_ADDRESS as `0x${string}`;
export const CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? 11155111);
export const CHAIN = CHAIN_ID === 1 ? mainnet : sepolia;

/** ETH payments need real ETH and somewhere to send it. A test network never pays for anything. */
export const ethPaymentsLive = () => CHAIN_ID === 1 && /^0x[0-9a-fA-F]{40}$/.test(PAYMENT_RECEIVER ?? '');
export const ethPaymentsOff = () => Response.json({ error: 'ETH payments are not open. Model plans can be paid on Polygon.' }, { status: 503 });

export const publicClient = createPublicClient({
  chain: CHAIN,
  transport: http(),
});

export async function verifyEthPayment(txHash: `0x${string}`): Promise<{
  valid: boolean;
  valueEth: string;
  from: string;
}> {
  const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
  const tx = await publicClient.getTransaction({ hash: txHash });

  const valid =
    receipt.status === 'success' &&
    tx.to?.toLowerCase() === PAYMENT_RECEIVER.toLowerCase();

  return {
    valid,
    valueEth: formatEther(tx.value),
    from: tx.from,
  };
}

export function ethToUsd(ethAmount: string): number {
  return parseFloat(ethAmount) * Number(process.env.ETH_PRICE_USD ?? 3000);
}

/**
 * A payment only counts for the wallet that sent it. Without this, anyone could
 * submit someone else's payment tx hash and take the credits.
 */
export function paymentBelongsTo(from: string, walletAddress?: string | null): boolean {
  return !!walletAddress && from.toLowerCase() === walletAddress.toLowerCase();
}

export function ethToTokens(ethAmount: string): number {
  const ethPriceUsd = Number(process.env.ETH_PRICE_USD ?? 3000);
  const tokensPerUsd = Number(process.env.TOKENS_PER_USD ?? 100_000);
  const usdValue = parseFloat(ethAmount) * ethPriceUsd;
  return Math.floor(usdValue * tokensPerUsd);
}

export { parseEther, formatEther };
