import { notFound } from 'next/navigation';
import { CHAIN_IDS, isChainId } from '@/lib/chains';
import { BlockView } from '@/components/explorer/BlockView';

// Block id comes from ?id= (height or hash) so this page can be prerendered per chain.
export const dynamicParams = false;
export function generateStaticParams() {
  return CHAIN_IDS.map(chain => ({ chain }));
}

export default async function BlockPage({ params }: { params: Promise<{ chain: string }> }) {
  const { chain } = await params;
  if (!isChainId(chain)) notFound();
  return <BlockView chain={chain} />;
}
