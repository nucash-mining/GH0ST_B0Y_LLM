'use client';
/**
 * Bearer-token session, shaped like next-auth/react's useSession/signIn/signOut
 * so pages barely change. Works cross-origin (GitHub Pages → VPS API),
 * where NextAuth's cookie session cannot.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { apiFetch, getStoredToken, setStoredToken } from './api';

export type SessionUser = {
  id: string;
  name?: string | null;
  email?: string | null;
  walletAddress?: string;
};
export type Session = { user: SessionUser };
type Status = 'loading' | 'authenticated' | 'unauthenticated';

type Ctx = {
  data: Session | null;
  status: Status;
  setSession: (s: Session | null) => void;
};

const SessionContext = createContext<Ctx>({
  data: null,
  status: 'loading',
  setSession: () => {},
});

// Module-level hook so signIn/signOut (plain functions, like next-auth's) can update the provider.
let pushSession: (s: Session | null) => void = () => {};

export function SessionProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Session | null>(null);
  const [status, setStatus] = useState<Status>('loading');

  const setSession = useCallback((s: Session | null) => {
    setData(s);
    setStatus(s ? 'authenticated' : 'unauthenticated');
  }, []);

  useEffect(() => {
    pushSession = setSession;
    if (!getStoredToken()) {
      setSession(null);
      return;
    }
    apiFetch('/api/session')
      .then(async r => {
        if (r.status === 401) {
          setStoredToken(null);
          return setSession(null);
        }
        if (!r.ok) throw new Error(String(r.status));
        setSession(await r.json());
      })
      // API unreachable: keep token, show signed-out until it's back.
      .catch(() => setSession(null));
  }, [setSession]);

  const value = useMemo(() => ({ data, status, setSession }), [data, status, setSession]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const { data, status } = useContext(SessionContext);
  return { data, status };
}

export async function signIn(
  provider: 'wallet' | 'email',
  credentials: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, ...credentials }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.token) return { ok: false, error: body.error ?? 'Sign-in failed' };
    setStoredToken(body.token);
    pushSession({ user: body.user });
    return { ok: true };
  } catch {
    return { ok: false, error: 'Oracle API unreachable' };
  }
}

export function signOut() {
  setStoredToken(null);
  pushSession(null);
}
