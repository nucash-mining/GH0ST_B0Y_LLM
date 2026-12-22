import { oraclePublicKey } from '@/lib/genesis-ledger';

// Public key that signs every oracle record on the 7 genesis chains (see lib/genesis-ledger.ts).
export async function GET() {
  const key = oraclePublicKey();
  if (!key) return Response.json({ error: 'Record signing is not configured' }, { status: 404 });
  return Response.json({ ...key, verify: 'Ed25519 over payload.sig.body; body.chain, body.action and body.payload must match the block' });
}
