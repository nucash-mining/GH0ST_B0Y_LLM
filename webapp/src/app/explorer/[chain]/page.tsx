import { notFound } from 'next/navigation';
import { CHAIN_IDS, isChainId } from '@/lib/chains';
import { ChainView } from '@/components/explorer/ChainView';

// The 7 chains are fixed, so every chain page is prerendered (works with static export).
export const dynamicParams = false;
export function generateStaticParams() {
  return CHAIN_IDS.map(chain => ({ chain }));
}

export default async function ChainPage({ params }: { params: Promise<{ chain: string }> }) {
  const { chain } = await params;
  if (!isChainId(chain)) notFound();
  return <ChainView chain={chain} />;
}
