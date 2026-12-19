'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from '@/lib/client-session';
import { apiFetch } from '@/lib/api';
import { ChatInterface } from '@/components/chat/ChatInterface';

const DEFAULT_MODEL = process.env.NEXT_PUBLIC_OLLAMA_DEFAULT_MODEL || 'llama3.2';

export default function ChatPage() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const [models, setModels] = useState<string[] | null>(null);

  useEffect(() => {
    if (status === 'unauthenticated') router.replace('/auth/signin?callbackUrl=/chat');
  }, [status, router]);

  useEffect(() => {
    apiFetch('/api/chains/status')
      .then(r => r.json())
      .then(d => setModels(Array.isArray(d.models) && d.models.length > 0 ? d.models : [DEFAULT_MODEL]))
      .catch(() => setModels([DEFAULT_MODEL]));
  }, []);

  if (!session || !models) {
    return (
      <div className="h-[calc(100vh-4rem)] flex items-center justify-center">
        <span className="text-ghost-cyan font-mono animate-pulse">Connecting to Oracle…</span>
      </div>
    );
  }

  return (
    <div className="h-[calc(100vh-4rem)] flex flex-col">
      <div className="border-b border-ghost-border px-6 py-3 bg-ghost-darker flex items-center gap-3">
        <span className="w-2 h-2 rounded-full bg-ghost-green animate-pulse" />
        <span className="font-mono text-xs text-ghost-muted">
          ORACLE CHAT — {session.user.walletAddress
            ? `${session.user.walletAddress.slice(0, 6)}…${session.user.walletAddress.slice(-4)}`
            : session.user.email}
        </span>
      </div>
      <ChatInterface
        models={models}
        defaultModel={models.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : models[0]}
      />
    </div>
  );
}
