'use client';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useAccount, useSignMessage } from 'wagmi';
import { useSession } from './client-session';
import { apiFetch } from './api';
import {
  Vault, browserStore, folderStore, remoteStore, ensureFolderPermission,
  savedBackendChoice, savedFolder, savedRemoteConfig, type VaultStore,
} from './vault';

type Ctx = {
  vault: Vault | null;
  privateMode: boolean;
  backend: VaultStore['kind'] | null;
  busy: boolean;
  error: string;
  unlock: (store?: VaultStore) => Promise<Vault | null>;
  lock: () => void;
  setPrivateMode: (on: boolean) => Promise<void>;
};

const VaultContext = createContext<Ctx | null>(null);

/** Rebuild the store the user picked last time (folder access may need a click to re-grant). */
async function restoreStore(address: string): Promise<VaultStore> {
  const kind = await savedBackendChoice();
  if (kind === 'remote') {
    const cfg = await savedRemoteConfig();
    if (cfg) return remoteStore(cfg);
  }
  if (kind === 'folder') {
    const h = await savedFolder();
    if (h && (await ensureFolderPermission(h))) return folderStore(h);
  }
  return browserStore(address);
}

export function VaultProvider({ children }: { children: ReactNode }) {
  const { data: session } = useSession();
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [vault, setVault] = useState<Vault | null>(null);
  const [privateMode, setPM] = useState(false);
  const [backend, setBackend] = useState<VaultStore['kind'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!session) { setPM(false); setVault(null); return; }
    apiFetch('/api/user/privacy').then(r => r.ok ? r.json() : null).then(d => d && setPM(!!d.privateMode)).catch(() => {});
    savedBackendChoice().then(setBackend).catch(() => {});
  }, [session]);

  // Vault key is bound to one wallet: lock if the connected wallet changes.
  useEffect(() => {
    if (vault && address && vault.address.toLowerCase() !== address.toLowerCase()) setVault(null);
  }, [address, vault]);

  const unlock = useCallback(async (store?: VaultStore) => {
    setError('');
    const wallet = session?.user.walletAddress;
    if (!wallet) { setError('Sign in with a wallet to use the private vault.'); return null; }
    if (!address || address.toLowerCase() !== wallet.toLowerCase()) {
      setError(`Connect the wallet you signed in with (${wallet.slice(0, 6)}…${wallet.slice(-4)}).`);
      return null;
    }
    setBusy(true);
    try {
      const s = store ?? (await restoreStore(wallet));
      const v = await Vault.unlock(wallet, s, message => signMessageAsync({ message }));
      setVault(v);
      setBackend(s.kind);
      return v;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not unlock vault');
      return null;
    } finally {
      setBusy(false);
    }
  }, [session, address, signMessageAsync]);

  const lock = useCallback(() => setVault(null), []);

  const setPrivateMode = useCallback(async (on: boolean) => {
    const r = await apiFetch('/api/user/privacy', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ privateMode: on }),
    });
    if (!r.ok) throw new Error('Could not change private mode');
    setPM(on);
  }, []);

  return (
    <VaultContext.Provider value={{ vault, privateMode, backend, busy, error, unlock, lock, setPrivateMode }}>
      {children}
    </VaultContext.Provider>
  );
}

export function useVault(): Ctx {
  const ctx = useContext(VaultContext);
  if (!ctx) throw new Error('useVault must be used inside VaultProvider');
  return ctx;
}
