/**
 * Token prices from what it costs a host to run the model: electricity, plus a little extra.
 *
 * Reference measurement (2026-12-23, an RTX 2080 Super Max-Q laptop GPU, Ollama, Q4_K_M,
 * 4k context; GPU board power sampled every 100 ms with nvidia-smi while generating):
 *   llama3.2:3b (fully on the GPU)  decode 68.0 tokens/s at 74.2 W   prefill 2391 tokens/s at 74.0 W
 *   qwen2.5:7b  (7% on the CPU: another program held 1.8 GB of VRAM)
 *                                   decode 17.4 tokens/s at 45.0 W   prefill 1097 tokens/s at 71.4 W
 * Decoding reads every weight once per token, so its speed falls in proportion to the model's
 * size in bytes; prompt reading (prefill) is compute-bound and scales the same way. Every other
 * model is therefore priced from the fully-on-GPU 3B run, scaled by its download size
 * (qwen2.5:7b scaled: 1017 tokens/s prefill, close to the 1097 measured).
 *
 * The rest of the computer (the CPU core feeding the GPU, RAM, fans) is not measurable on that
 * laptop without root, so a flat SYSTEM_W is added, and the total is divided by the power
 * supply's efficiency. Electricity is priced at ELECTRICITY_USD_PER_KWH (default $0.11, a US
 * average). The price a user pays per token is:
 *     host cost × (1 + HOST_MARGIN) ÷ PROVIDER_SHARE
 * so the host's share of every token (PROVIDER_SHARE, 80%) is its electricity plus HOST_MARGIN.
 * A $5 model plan includes $5 of these list prices, so a subscriber who uses the whole allowance
 * still leaves hosts HOST_MARGIN above their electricity; most subscribers use far less, and the
 * whole host share of their payment still goes to the hosts that served them.
 */

import { LADDER_BY_ID } from './model-ladder';

export const ELECTRICITY_USD_PER_KWH = Number(process.env.NEXT_PUBLIC_ELECTRICITY_USD_PER_KWH ?? process.env.ELECTRICITY_USD_PER_KWH ?? 0.11);
export const HOST_MARGIN = Number(process.env.NEXT_PUBLIC_HOST_MARGIN ?? process.env.HOST_MARGIN ?? 0.25);
const PROVIDER_SHARE_FOR_PRICE = Number(process.env.NEXT_PUBLIC_PROVIDER_SHARE ?? process.env.PROVIDER_REVENUE_SHARE ?? 0.8);

export const REFERENCE = {
  host: 'RTX 2080 Super Max-Q laptop GPU',
  measuredOn: '2026-12-23',
  model: 'llama3.2:3b',
  modelGb: 2.0,
  decodeTps: 68.0,
  decodeGpuW: 74.2,
  prefillTps: 2391,
  prefillGpuW: 74.0,
  idleLoadedGpuW: 27.3,
  crossCheck: { model: 'qwen2.5:7b', decodeTps: 17.4, decodeGpuW: 45.0, prefillTps: 1097, prefillGpuW: 71.4, note: '7% of the model ran on the CPU (another program held 1.8 GB of VRAM)' },
};
export const SYSTEM_W = 25;          // rest of the computer while the GPU serves
export const PSU_EFFICIENCY = 0.9;
const J_PER_KWH = 3.6e6;

/** Download size in GB (≈ bytes read per generated token). Unknown models: ~0.62 GB per billion parameters at Q4. */
export function modelGb(model: string): number {
  const known = LADDER_BY_ID[model] ?? LADDER_BY_ID[model.replace(/:latest$/, '')];
  if (known) return known.diskGb;
  const name = (model || '').toLowerCase();
  const m = name.match(/(\d+(?:\.\d+)?)b\b/);
  if (m) return Math.max(0.3, parseFloat(m[1]) * 0.62);
  if (name.includes('mixtral')) return 26;
  return 4.7;   // untagged names default to their ~7-8B variant
}

export type ModelEnergy = {
  model: string;
  gb: number;
  decodeTps: number;          // tokens/s generating, on the reference GPU
  prefillTps: number;
  outputJ: number;            // wall-socket joules per generated token
  inputJ: number;             // per prompt token
  outputCostPerMTok: number;  // host electricity, USD per million tokens
  inputCostPerMTok: number;
  outputPerMTok: number;      // list price, USD per million tokens
  inputPerMTok: number;
  inputWeight: number;        // a prompt token's cost relative to a generated one (payout weighting)
};

export function modelEnergy(model: string): ModelEnergy {
  const gb = modelGb(model);
  const scale = REFERENCE.modelGb / gb;
  const decodeTps = REFERENCE.decodeTps * scale;
  const prefillTps = REFERENCE.prefillTps * scale;
  const outputJ = (REFERENCE.decodeGpuW + SYSTEM_W) / decodeTps / PSU_EFFICIENCY;
  const inputJ = (REFERENCE.prefillGpuW + SYSTEM_W) / prefillTps / PSU_EFFICIENCY;
  const usdPerJ = ELECTRICITY_USD_PER_KWH / J_PER_KWH;
  const outputCostPerMTok = outputJ * 1e6 * usdPerJ;
  const inputCostPerMTok = inputJ * 1e6 * usdPerJ;
  const k = (1 + HOST_MARGIN) / PROVIDER_SHARE_FOR_PRICE;
  return {
    model, gb, decodeTps, prefillTps, outputJ, inputJ, outputCostPerMTok, inputCostPerMTok,
    outputPerMTok: round(outputCostPerMTok * k), inputPerMTok: round(inputCostPerMTok * k),
    inputWeight: inputJ / outputJ,
  };
}

/** Energy-weighted work in "generated-token equivalents": what payouts are split by. */
export function workUnits(model: string, inputTokens: number, outputTokens: number): number {
  return outputTokens + inputTokens * modelEnergy(model).inputWeight;
}

/** Tokens a dollar of list price buys when split like a typical chat (3 prompt tokens per generated one). */
export function tokensPerUsd(model: string, inputPerOutput = 3): number {
  const e = modelEnergy(model);
  const usdPerOutput = (e.outputPerMTok + inputPerOutput * e.inputPerMTok) / 1e6;
  return (1 + inputPerOutput) / usdPerOutput;
}

function round(x: number): number {
  return Math.ceil(x * 1e5) / 1e5;   // never round a price below cost
}
