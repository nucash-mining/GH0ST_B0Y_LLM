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

import { LADDER, LADDER_BY_ID, type LadderModel } from './model-ladder';
import { modelEnergy } from './energy-pricing';

export const CREDITS_PER_USD = Number(process.env.NEXT_PUBLIC_CREDITS_PER_USD ?? process.env.TOKENS_PER_USD ?? 100_000);
export const PROVIDER_SHARE = Number(process.env.NEXT_PUBLIC_PROVIDER_SHARE ?? process.env.PROVIDER_REVENUE_SHARE ?? 0.8);

/** Part of the host share paid to the node that served the request. All of it unless the server holds some back. */
export const WORK_SHARE = Math.min(1, Math.max(0, Number(process.env.PAYOUT_WORK_SHARE ?? 1)));

export type ModelTier = {
  id: 'small' | 'medium' | 'large' | 'xl';
  label: string;
  examples: string;
  inputPerMTok: number;   // USD
  outputPerMTok: number;  // USD
};

// Prices come from the model's own energy cost (lib/energy-pricing.ts): each request is priced
// for its exact model. A tier's figures are those of its largest model, i.e. the most a model in
// that tier costs.
const tierPrice = (model: string) => {
  const e = modelEnergy(model);
  return { inputPerMTok: e.inputPerMTok, outputPerMTok: e.outputPerMTok };
};
export const MODEL_TIERS: ModelTier[] = [
  { id: 'small',  label: 'Small (≤ 4B)',   examples: 'llama3.2:3b, phi3.5',          ...tierPrice('phi3.5') },
  { id: 'medium', label: 'Medium (5–14B)', examples: 'qwen2.5:7b, llama3.1:8b, qwen2.5:14b', ...tierPrice('qwen2.5:14b') },
  { id: 'large',  label: 'Large (15–40B)', examples: 'qwen2.5:32b, mixtral',         ...tierPrice('qwen2.5:32b') },
  { id: 'xl',     label: 'XL (> 40B)',     examples: 'llama3.1:70b',                 ...tierPrice('llama3.1:70b') },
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

/** List price of one model, USD per million tokens (host electricity + margin, ÷ host share). */
export function modelPrice(model: string): { inputPerMTok: number; outputPerMTok: number } {
  return tierPrice(model);
}

export function priceUsage(model: string, inputTokens: number, outputTokens: number): Charge {
  const tier = tierForModel(model);
  const price = modelPrice(model);
  const costUsd = (inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1_000_000;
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
  upTo: ModelTier['id'];     // biggest model tier its credits pay for; every smaller tier is included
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

function plan(id: Plan['id'], name: string, upTo: Plan['upTo'], priceUsd: number, bonus: number, features: string[]): Plan {
  // Bonus usage, capped so the plan stays host-safe.
  const includedUsd = Math.min(priceUsd * (1 + bonus), maxIncludedUsd(priceUsd));
  return { id, name, upTo, priceUsd, includedUsd: Math.floor(includedUsd * 100) / 100, features };
}

/** Smallest models to biggest. Only list what the network really does. */
export const PLANS: Plan[] = [
  plan('wraith', 'Wraith', 'small', 9, 0.15, [
    'More answering time than free accounts when the network is busy',
    'Private vault (wallet-encrypted chats, GH0ST.MD, spine)',
  ]),
  plan('phantom', 'Phantom', 'medium', 29, 0.2, ['Everything in Wraith']),
  plan('specter', 'Specter', 'xl', 99, 0.25, ['Everything in Phantom']),
];

const tierRank = (id: ModelTier['id']) => MODEL_TIERS.findIndex(t => t.id === id);

/** Do this plan's credits pay for this model? Other models are paid from the credit balance. */
export function planCovers(planId: string, model: string): boolean {
  const p = PLANS.find(x => x.id === planId);
  return !!p && tierRank(tierForModel(model).id) <= tierRank(p.upTo);
}

/** The models a plan adds to the plan below it, smallest first. */
export function planAdds(p: Plan): LadderModel[] {
  const below = PLANS[PLANS.indexOf(p) - 1];
  return LADDER.filter(m => planCovers(p.id, m.id) && !(below && planCovers(below.id, m.id)));
}

export const PLAN_BY_ID = Object.fromEntries(PLANS.map(p => [p.id, p])) as Record<Plan['id'], Plan>;

export function planCredits(p: Plan): number {
  return Math.floor(p.includedUsd * CREDITS_PER_USD);
}

/** Rough token count (≈4 chars/token), same heuristic the chat route has always used. */
export function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

export const MAX_BILLED_OUTPUT_TOKENS = 8192;
const MAX_TOKENS_PER_SEC = 1000;   // faster than any model here runs on one computer

/**
 * Tokens of a reply that are charged to the user and paid to the host. A host sends the text, so
 * without a limit it could pad replies to be paid more: count at most what could have been
 * generated in the time it took, and never more than MAX_BILLED_OUTPUT_TOKENS.
 */
export function billableOutputTokens(text: string, elapsedMs: number): number {
  const possible = 64 + Math.floor(Math.max(0, elapsedMs) / 1000 * MAX_TOKENS_PER_SEC);
  return Math.min(estimateTokens(text), MAX_BILLED_OUTPUT_TOKENS, possible);
}
