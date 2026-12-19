/**
 * Usage billing, modelled on how Claude's API charges:
 *   - separate prices for input and output tokens, per million tokens (MTok)
 *   - the price depends on the model's size tier
 *   - persistent context (GH0ST.MD, like CLAUDE.md) is sent with each request and billed as input
 *
 * Balances are kept in "credits" (the existing TokenBalance unit). CREDITS_PER_USD
 * converts between them. Shared by server (charging) and client (price tables).
 *
 * Host economics
 * ──────────────
 * Every job pays its node PROVIDER_SHARE × the job's list price — whether the user
 * paid with credits or a subscription. A plan is only offered if, even when the
 * subscriber uses the whole allowance, the plan price covers what providers are owed:
 *     includedUsd × PROVIDER_SHARE ≤ priceUsd
 * so subscriptions can never leave hosts unpaid.
 */

import { LADDER_BY_ID } from './model-ladder';

export const CREDITS_PER_USD = Number(process.env.NEXT_PUBLIC_CREDITS_PER_USD ?? process.env.TOKENS_PER_USD ?? 100_000);
export const PROVIDER_SHARE = Number(process.env.NEXT_PUBLIC_PROVIDER_SHARE ?? process.env.PROVIDER_REVENUE_SHARE ?? 0.8);

export type ModelTier = {
  id: 'small' | 'medium' | 'large' | 'xl';
  label: string;
  examples: string;
  inputPerMTok: number;   // USD
  outputPerMTok: number;  // USD
};

export const MODEL_TIERS: ModelTier[] = [
  { id: 'small',  label: 'Small (≤ 4B)',   examples: 'llama3.2:3b, phi3:mini',       inputPerMTok: 0.10, outputPerMTok: 0.40 },
  { id: 'medium', label: 'Medium (5–14B)', examples: 'llama3.2, mistral, qwen2.5:7b', inputPerMTok: 0.30, outputPerMTok: 1.20 },
  { id: 'large',  label: 'Large (15–40B)', examples: 'qwen2.5:32b, mixtral',         inputPerMTok: 0.80, outputPerMTok: 3.20 },
  { id: 'xl',     label: 'XL (> 40B)',     examples: 'llama3.1:70b',                 inputPerMTok: 2.00, outputPerMTok: 8.00 },
];

export function tierForModel(model: string): ModelTier {
  const known = LADDER_BY_ID[model];
  if (known) return MODEL_TIERS.find(t => t.id === known.tier)!;
  const m = (model || '').toLowerCase();
  const size = m.match(/(\d+(?:\.\d+)?)b\b/);
  if (size) {
    const b = parseFloat(size[1]);
    if (b > 40) return MODEL_TIERS[3];
    if (b >= 15) return MODEL_TIERS[2];
    if (b > 4) return MODEL_TIERS[1];
    return MODEL_TIERS[0];
  }
  if (m.includes('mixtral')) return MODEL_TIERS[2];
  return MODEL_TIERS[1]; // untagged names default to their ~7-8B variant
}

export type Charge = {
  tier: ModelTier['id'];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  credits: number;          // what the user is charged
  providerUsd: number;      // what the serving node earns
};

export function priceUsage(model: string, inputTokens: number, outputTokens: number): Charge {
  const tier = tierForModel(model);
  const costUsd = (inputTokens * tier.inputPerMTok + outputTokens * tier.outputPerMTok) / 1_000_000;
  return {
    tier: tier.id,
    inputTokens,
    outputTokens,
    costUsd,
    credits: Math.max(1, Math.ceil(costUsd * CREDITS_PER_USD)),
    providerUsd: costUsd * PROVIDER_SHARE,
  };
}

// ── Subscriptions ───────────────────────────────────────────────────────────

export type Plan = {
  id: 'wraith' | 'phantom' | 'specter';
  name: string;
  priceUsd: number;          // per month
  includedUsd: number;       // list-price usage included per month
  features: string[];
};

/** Most usage a plan can include and still fully pay providers at 100% utilization. */
export function maxIncludedUsd(priceUsd: number): number {
  return priceUsd / PROVIDER_SHARE;
}

export function planIsHostSafe(p: Pick<Plan, 'priceUsd' | 'includedUsd'>): boolean {
  return p.includedUsd * PROVIDER_SHARE <= p.priceUsd + 1e-9;
}

function plan(id: Plan['id'], name: string, priceUsd: number, bonus: number, features: string[]): Plan {
  // Bonus usage, capped so the plan stays host-safe.
  const includedUsd = Math.min(priceUsd * (1 + bonus), maxIncludedUsd(priceUsd));
  return { id, name, priceUsd, includedUsd: Math.floor(includedUsd * 100) / 100, features };
}

export const PLANS: Plan[] = [
  plan('wraith', 'Wraith', 9, 0.15, [
    'Private vault (wallet-encrypted chats, GH0ST.MD, spine)',
    'All model tiers',
  ]),
  plan('phantom', 'Phantom', 29, 0.2, [
    'Everything in Wraith',
    'Priority routing to the fastest nodes',
    'Own-node-only private mode',
  ]),
  plan('specter', 'Specter', 99, 0.25, [
    'Everything in Phantom',
    'Large & XL models prioritised',
    'Pin a preferred host node',
  ]),
];

export const PLAN_BY_ID = Object.fromEntries(PLANS.map(p => [p.id, p])) as Record<Plan['id'], Plan>;

export function planCredits(p: Plan): number {
  return Math.floor(p.includedUsd * CREDITS_PER_USD);
}

/** Rough token count (≈4 chars/token), same heuristic the chat route has always used. */
export function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}
