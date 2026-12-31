/** The oracle's own Ollama. Only ever the loopback address: nothing a user or host sends can change it. */
import { LOCAL_OLLAMA } from './guard';
import { withIdentity } from './identity';
import type { ChatTurn, JobOptions } from './wattx-seal';

export type ChatRun = { content: string; promptTokens: number; outputTokens: number };

export async function runLocalChat(model: string, messages: (ChatTurn | { role: 'system'; content: string })[], options: JobOptions): Promise<ChatRun> {
  const res = await fetch(`${LOCAL_OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: withIdentity(model, messages), stream: false, options }),
    signal: AbortSignal.timeout(5 * 60_000),
  });
  if (!res.ok) throw new Error(`Ollama error ${res.status}`);
  const d = await res.json() as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
  return { content: d.message?.content ?? '', promptTokens: d.prompt_eval_count ?? 0, outputTokens: d.eval_count ?? 0 };
}

export async function listModels(): Promise<string[]> {
  try {
    const res = await fetch(`${LOCAL_OLLAMA}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models ?? []).map((m: { name: string }) => m.name);
  } catch {
    return [];
  }
}

export async function isOllamaRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${LOCAL_OLLAMA}/api/tags`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}
