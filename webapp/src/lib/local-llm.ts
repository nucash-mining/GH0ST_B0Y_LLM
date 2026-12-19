'use client';
/**
 * Run a model on the user's own device — free, private (nothing leaves the machine),
 * and sized to whatever hardware it has:
 *
 *   ollama  — a local Ollama server (best: native speed, any ladder model it has pulled)
 *   webgpu  — WebLLM in the browser on the GPU (q4f16, or q4f32 without shader-f16)
 *   cpu     — transformers.js / ONNX in WebAssembly: tiny models that run anywhere
 *
 * Libraries load from a CDN only when local mode is first used, so they don't
 * weigh down the site for everyone else.
 */
import { CPU_BROWSER_MODELS, LADDER, LADDER_BY_ID, fitsFor } from './model-ladder';

const WEBLLM_URL = 'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm';
const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm';
const LOCAL_OLLAMA = 'http://127.0.0.1:11434';

export type LocalEngineKind = 'ollama' | 'webgpu' | 'cpu';

export type LocalHardware = {
  threads: number;
  memoryGb: number | null;          // navigator.deviceMemory (browsers cap it at 8)
  webgpu: boolean;
  shaderF16: boolean;
  gpuBufferMb: number | null;       // largest single GPU buffer the adapter allows
  gpuName: string | null;
  ollama: { up: boolean; models: string[] };
};

export type LocalPlan = {
  engine: LocalEngineKind;
  modelId: string;                  // engine-specific id
  label: string;
  approxMb: number;                 // download/VRAM size
  why: string;
};

type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

// ── detection ────────────────────────────────────────────────────────────────

export async function detectLocalHardware(): Promise<LocalHardware> {
  const nav = navigator as Navigator & { deviceMemory?: number; gpu?: { requestAdapter: () => Promise<unknown> } };
  const hw: LocalHardware = {
    threads: nav.hardwareConcurrency || 2,
    memoryGb: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    webgpu: false,
    shaderF16: false,
    gpuBufferMb: null,
    gpuName: null,
    ollama: { up: false, models: [] },
  };

  try {
    const adapter = (await nav.gpu?.requestAdapter()) as
      | { features: Set<string>; limits: { maxBufferSize: number }; info?: { description?: string; vendor?: string } }
      | null | undefined;
    if (adapter) {
      hw.webgpu = true;
      hw.shaderF16 = adapter.features.has('shader-f16');
      hw.gpuBufferMb = Math.round(adapter.limits.maxBufferSize / (1024 * 1024));
      hw.gpuName = adapter.info?.description || adapter.info?.vendor || null;
    }
  } catch { /* no WebGPU */ }

  try {
    // Needs Ollama started with OLLAMA_ORIGINS allowing this site.
    const r = await fetch(`${LOCAL_OLLAMA}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const d = await r.json();
      hw.ollama = { up: true, models: (d.models ?? []).map((m: { name: string }) => m.name) };
    }
  } catch { /* not running or blocked */ }

  return hw;
}

/**
 * Pick the best smooth option. The browser can't see VRAM directly, so for WebGPU we
 * budget from device memory (integrated GPUs share it) and the adapter's buffer limit.
 */
export function planLocal(hw: LocalHardware): LocalPlan {
  const mem = hw.memoryGb ?? 4;

  if (hw.ollama.up && hw.ollama.models.length) {
    // Ollama knows the real GPU/RAM; the browser doesn't (deviceMemory caps at 8). Use the
    // best ladder model the user has pulled; CPU-only machines get a CPU-smooth one if present.
    const installedLadder = LADDER.filter(m => hw.ollama.models.some(n => n === m.id || n === `${m.id}:latest` || n.startsWith(`${m.id}-`)))
      .sort((a, b) => b.quality - a.quality);
    const cpuSmooth = hw.webgpu ? [] : fitsFor({ vramGb: 0, ramGb: Math.max(mem, 8), threads: hw.threads }).map(f => f.model.id);
    const pick = installedLadder.find(m => !cpuSmooth.length || cpuSmooth.includes(m.id)) ?? installedLadder[0];
    const name = pick ? hw.ollama.models.find(n => n === pick.id || n.startsWith(pick.id)) ?? pick.id : hw.ollama.models[0];
    return {
      engine: 'ollama', modelId: name, label: pick?.label ?? name, approxMb: Math.round((pick?.diskGb ?? 2) * 1024),
      why: 'Local Ollama is running: native speed on your own hardware',
    };
  }

  if (hw.webgpu) {
    const budgetMb = Math.min(
      mem >= 8 ? 6000 : mem >= 4 ? 2600 : 1200,
      hw.gpuBufferMb ? hw.gpuBufferMb * 4 : Infinity,   // models split weights across several buffers
    );
    const candidates = LADDER.filter(m => m.webllm)
      .map(m => ({ m, id: hw.shaderF16 ? m.webllm!.f16 : m.webllm!.f32, mb: hw.shaderF16 ? m.webllm!.f16Mb : m.webllm!.f32Mb }))
      .filter(c => c.mb <= budgetMb)
      .sort((a, b) => b.m.quality - a.m.quality);
    if (candidates.length) {
      const c = candidates[0];
      return {
        engine: 'webgpu', modelId: c.id, label: c.m.label, approxMb: Math.round(c.mb),
        why: `WebGPU${hw.gpuName ? ` on ${hw.gpuName}` : ''}: ${c.m.label} fits a ~${(budgetMb / 1024).toFixed(1)} GB budget`,
      };
    }
  }

  const cpu = [...CPU_BROWSER_MODELS].reverse().find(m => mem >= m.ramGb * 2 && hw.threads >= m.minThreads) ?? CPU_BROWSER_MODELS[0];
  return {
    engine: 'cpu', modelId: cpu.id, label: cpu.label, approxMb: Math.round(cpu.ramGb * 300),
    why: hw.webgpu ? 'GPU too small for a WebGPU model, using a tiny CPU model' : 'No WebGPU here, using a tiny CPU model that runs on any machine',
  };
}

// ── engines ──────────────────────────────────────────────────────────────────

export interface LocalEngine {
  plan: LocalPlan;
  chat(messages: Msg[], onToken: (t: string) => void, signal?: AbortSignal): Promise<string>;
  dispose(): Promise<void>;
}

type Progress = (p: { text: string; fraction?: number }) => void;

// Keep the CDN URL out of the bundler's reach.
const cdnImport = (url: string) => import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url);

export async function loadLocalEngine(plan: LocalPlan, onProgress: Progress): Promise<LocalEngine> {
  if (plan.engine === 'ollama') {
    onProgress({ text: `Using local Ollama · ${plan.modelId}`, fraction: 1 });
    return {
      plan,
      async chat(messages, onToken, signal) {
        const r = await fetch(`${LOCAL_OLLAMA}/api/chat`, {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: plan.modelId, messages, stream: true }),
        });
        if (!r.ok || !r.body) throw new Error(`Local Ollama error ${r.status}`);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '', text = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const t = JSON.parse(line).message?.content ?? '';
            if (t) { text += t; onToken(t); }
          }
        }
        return text;
      },
      async dispose() {},
    };
  }

  if (plan.engine === 'webgpu') {
    onProgress({ text: 'Loading WebLLM…' });
    const webllm = await cdnImport(WEBLLM_URL);
    const engine = await webllm.CreateMLCEngine(plan.modelId, {
      initProgressCallback: (r: { text: string; progress: number }) => onProgress({ text: r.text, fraction: r.progress }),
    });
    return {
      plan,
      async chat(messages, onToken, signal) {
        const stream = await engine.chat.completions.create({ messages, stream: true });
        let text = '';
        for await (const chunk of stream) {
          if (signal?.aborted) { engine.interruptGenerate?.(); break; }
          const t = chunk.choices?.[0]?.delta?.content ?? '';
          if (t) { text += t; onToken(t); }
        }
        return text;
      },
      async dispose() { await engine.unload?.(); },
    };
  }

  onProgress({ text: 'Loading transformers.js…' });
  const tf = await cdnImport(TRANSFORMERS_URL);
  const generator = await tf.pipeline('text-generation', plan.modelId, {
    dtype: 'q4',
    device: 'wasm',
    progress_callback: (p: { status: string; progress?: number; file?: string }) => {
      if (p.status === 'progress') onProgress({ text: `Downloading ${p.file ?? 'model'}`, fraction: (p.progress ?? 0) / 100 });
    },
  });
  return {
    plan,
    async chat(messages, onToken, signal) {
      let text = '';
      const streamer = new tf.TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        callback_function: (t: string) => { if (!signal?.aborted) { text += t; onToken(t); } },
      });
      await generator(messages, { max_new_tokens: 384, do_sample: false, streamer });
      return text;
    },
    async dispose() { await generator.dispose?.(); },
  };
}

/** Ladder label for an Ollama tag, if known. */
export function ladderLabel(id: string): string {
  return LADDER_BY_ID[id]?.label ?? id;
}
