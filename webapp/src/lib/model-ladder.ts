/**
 * Model ladder — which open model runs smoothly on which hardware.
 *
 * One ladder of quantized open models (Q4, ~4k context), smallest to largest. For any
 * hardware — a provider node's shared allocation, the whole online network, or the
 * user's own device — we pick the highest rung that fits with headroom AND is fast
 * enough to feel smooth (≥ SMOOTH_TOKENS_PER_SEC).
 *
 * Memory figures: Ollama Q4_K_M weights + KV cache/overhead at 4k context.
 * WebLLM ids/VRAM come from @mlc-ai/web-llm 0.2.89's prebuilt config (q4f16 needs the
 * WebGPU "shader-f16" feature; q4f32 is the fallback). ONNX ids are transformers.js
 * builds used on CPU-only browsers.
 */

import type { ModelTier } from './billing';

export type LadderModel = {
  id: string;              // Ollama tag (network nodes, local Ollama)
  label: string;
  paramsB: number;
  tier: ModelTier['id'];   // billing tier
  vramGb: number;          // GPU memory to run comfortably
  ramGb: number;           // system RAM to run CPU-only
  diskGb: number;          // download size (≈ bytes read per token)
  minThreads: number;      // CPU-only: threads for usable speed
  quality: number;         // 1 (tiny) … 10 (frontier-ish), for ranking
  webllm?: { f16: string; f16Mb: number; f32: string; f32Mb: number };
};

export const SMOOTH_TOKENS_PER_SEC = 8;
const GPU_HEADROOM = 0.9;      // use at most 90% of available VRAM
const CPU_RAM_HEADROOM = 1.25; // need 25% spare RAM beyond the model
const MAX_CPU_PARAMS_B = 8;    // beyond this, CPU-only inference isn't smooth on consumer chips

// vramGb: GPU memory to load the model with a working context. fitOn() keeps 10% spare on top, so a
// 24 GB card runs 32B models and 48 GB (two 24 GB cards) runs 70B, as they do in practice.
export const LADDER: LadderModel[] = [
  { id: 'qwen2.5:0.5b', label: 'Qwen2.5 0.5B', paramsB: 0.5, tier: 'small', vramGb: 1.0, ramGb: 1.5, diskGb: 0.4, minThreads: 2, quality: 1,
    webllm: { f16: 'Qwen2.5-0.5B-Instruct-q4f16_1-MLC', f16Mb: 945, f32: 'Qwen2.5-0.5B-Instruct-q4f32_1-MLC', f32Mb: 1060 } },
  { id: 'llama3.2:1b', label: 'Llama 3.2 1B', paramsB: 1.2, tier: 'small', vramGb: 1.8, ramGb: 2.5, diskGb: 1.3, minThreads: 2, quality: 2,
    webllm: { f16: 'Llama-3.2-1B-Instruct-q4f16_1-MLC', f16Mb: 879, f32: 'Llama-3.2-1B-Instruct-q4f32_1-MLC', f32Mb: 1129 } },
  { id: 'qwen2.5:1.5b', label: 'Qwen2.5 1.5B', paramsB: 1.5, tier: 'small', vramGb: 2.0, ramGb: 3.0, diskGb: 1.0, minThreads: 4, quality: 3,
    webllm: { f16: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC', f16Mb: 1630, f32: 'Qwen2.5-1.5B-Instruct-q4f32_1-MLC', f32Mb: 1889 } },
  { id: 'llama3.2:3b', label: 'Llama 3.2 3B', paramsB: 3.2, tier: 'small', vramGb: 3.0, ramGb: 4.5, diskGb: 2.0, minThreads: 4, quality: 4,
    webllm: { f16: 'Llama-3.2-3B-Instruct-q4f16_1-MLC', f16Mb: 2264, f32: 'Llama-3.2-3B-Instruct-q4f32_1-MLC', f32Mb: 2952 } },
  { id: 'phi3.5', label: 'Phi-3.5 mini 3.8B', paramsB: 3.8, tier: 'small', vramGb: 3.5, ramGb: 5.0, diskGb: 2.2, minThreads: 4, quality: 5,
    webllm: { f16: 'Phi-3.5-mini-instruct-q4f16_1-MLC', f16Mb: 3672, f32: 'Phi-3.5-mini-instruct-q4f32_1-MLC', f32Mb: 5483 } },
  { id: 'qwen2.5:7b', label: 'Qwen2.5 7B', paramsB: 7.6, tier: 'medium', vramGb: 6.0, ramGb: 9.0, diskGb: 4.7, minThreads: 6, quality: 6 },
  { id: 'llama3.1:8b', label: 'Llama 3.1 8B', paramsB: 8.0, tier: 'medium', vramGb: 6.5, ramGb: 10, diskGb: 4.9, minThreads: 6, quality: 6,
    webllm: { f16: 'Llama-3.1-8B-Instruct-q4f16_1-MLC', f16Mb: 5001, f32: 'Llama-3.1-8B-Instruct-q4f32_1-MLC', f32Mb: 6101 } },
  { id: 'qwen2.5:14b', label: 'Qwen2.5 14B', paramsB: 14.8, tier: 'medium', vramGb: 10.5, ramGb: 17, diskGb: 9.0, minThreads: 8, quality: 7 },
  { id: 'qwen2.5:32b', label: 'Qwen2.5 32B', paramsB: 32.8, tier: 'large', vramGb: 21, ramGb: 36, diskGb: 20, minThreads: 12, quality: 8 },
  { id: 'llama3.1:70b', label: 'Llama 3.1 70B', paramsB: 70.6, tier: 'xl', vramGb: 43, ramGb: 72, diskGb: 43, minThreads: 16, quality: 9 },
  { id: 'llama3.3:70b', label: 'Llama 3.3 70B', paramsB: 70.6, tier: 'xl', vramGb: 43, ramGb: 72, diskGb: 43, minThreads: 16, quality: 10 },
  { id: 'qwen2.5:72b', label: 'Qwen2.5 72B', paramsB: 72.7, tier: 'xl', vramGb: 50, ramGb: 76, diskGb: 47, minThreads: 16, quality: 10 },
];

export const LADDER_BY_ID = Object.fromEntries(LADDER.map(m => [m.id, m])) as Record<string, LadderModel>;

/** Browser CPU-only tier (transformers.js / ONNX, q4). For machines with no usable GPU. */
export const CPU_BROWSER_MODELS = [
  { id: 'HuggingFaceTB/SmolLM2-135M-Instruct', label: 'SmolLM2 135M', ramGb: 0.5, minThreads: 1, quality: 0.3 },
  { id: 'HuggingFaceTB/SmolLM2-360M-Instruct', label: 'SmolLM2 360M', ramGb: 1.0, minThreads: 2, quality: 0.6 },
  { id: 'onnx-community/Qwen2.5-0.5B-Instruct', label: 'Qwen2.5 0.5B', ramGb: 1.5, minThreads: 4, quality: 1 },
];

/** VRAM a model needs (GB). Unknown tags: guess from the size suffix. */
export function modelVramGb(model: string): number {
  const m = LADDER_BY_ID[model];
  if (m) return m.vramGb;
  const size = model.toLowerCase().match(/(\d+(?:\.\d+)?)b\b/);
  if (size) return Math.max(1, parseFloat(size[1]) * 0.62 + 0.8);
  return 6;
}

export type Hardware = { vramGb: number; ramGb: number; threads: number; gpuBandwidthGBs?: number };

/** Rough generation speed. Decoding is memory-bound: tok/s ≈ bandwidth / bytes per token. */
export function estTokensPerSec(m: LadderModel, hw: Hardware, onGpu: boolean): number {
  if (onGpu) return (hw.gpuBandwidthGBs ?? 350) / m.diskGb * 0.7;
  // dual-channel DDR4/DDR5 ≈ 40-80 GB/s shared across threads; few threads can't saturate it
  const cpuBw = Math.min(60, 6 * Math.max(1, hw.threads));
  return cpuBw / m.diskGb * 0.6;
}

export type Fit = { model: LadderModel; onGpu: boolean; tokensPerSec: number };

export function fitOn(m: LadderModel, hw: Hardware): Fit | null {
  if (hw.vramGb > 0 && m.vramGb <= hw.vramGb * GPU_HEADROOM) {
    const tps = estTokensPerSec(m, hw, true);
    if (tps >= SMOOTH_TOKENS_PER_SEC) return { model: m, onGpu: true, tokensPerSec: tps };
  }
  if (m.paramsB <= MAX_CPU_PARAMS_B && hw.ramGb >= m.ramGb * CPU_RAM_HEADROOM && hw.threads >= m.minThreads) {
    const tps = estTokensPerSec(m, hw, false);
    if (tps >= SMOOTH_TOKENS_PER_SEC) return { model: m, onGpu: false, tokensPerSec: tps };
  }
  return null;
}

/** Every ladder model that runs smoothly on this hardware, best first. */
export function fitsFor(hw: Hardware): Fit[] {
  return LADDER.map(m => fitOn(m, hw)).filter((f): f is Fit => !!f).sort((a, b) => b.model.quality - a.model.quality);
}

export function bestFor(hw: Hardware): Fit | null {
  return fitsFor(hw)[0] ?? null;
}

/** Can a provider node run this model within what its operator shares? */
export function allocationCanRun(alloc: { vram: number; cpu: number; ram: number }, model: string): boolean {
  const m = LADDER_BY_ID[model];
  if (!m) return alloc.vram >= modelVramGb(model);
  return !!fitOn(m, { vramGb: alloc.vram, ramGb: alloc.ram, threads: alloc.cpu });
}

/**
 * What a node should keep pulled for its allocation: its best fit plus a smaller
 * rung, so it can still serve when the big model is busy or the queue wants speed.
 * `allowed` limits it to models the network can use (verify and pay for): a host should never
 * download a model that can't earn.
 */
export function modelsForAllocation(alloc: { vram: number; cpu: number; ram: number }, allowed: (id: string) => boolean = () => true): string[] {
  const fits = fitsFor({ vramGb: alloc.vram, ramGb: alloc.ram, threads: alloc.cpu }).filter(f => allowed(f.model.id));
  if (!fits.length) return [];
  const best = fits[0].model;
  const smaller = fits.find(f => f.model.quality <= best.quality - 2) ?? fits[fits.length - 1];
  return [...new Set([best.id, smaller.model.id])];
}

/** Bigger models this allocation could run that the network can't use yet (no reference can verify them). */
export function upgradesForAllocation(alloc: { vram: number; cpu: number; ram: number }, allowed: (id: string) => boolean): string[] {
  const fits = fitsFor({ vramGb: alloc.vram, ramGb: alloc.ram, threads: alloc.cpu });
  const bestAllowed = fits.find(f => allowed(f.model.id))?.model.quality ?? 0;
  return fits.filter(f => !allowed(f.model.id) && f.model.quality > bestAllowed).map(f => f.model.id);
}
