'use client';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useAccount, useSwitchChain } from 'wagmi';
import { ACCOUNT_CHAINS, chainById, type AccountChainId } from './registry';

const KEY = 'ghostboy.chain';
type Ctx = {
  chainId: AccountChainId;
  choose: (id: AccountChainId) => void;
  /** The connected wallet is on the chosen chain. */
  onChain: boolean;
  switching: boolean;
  error: string;
};
const AccountChain = createContext<Ctx | null>(null);

/** The chain a visitor picked for their account, kept across pages. Choosing one also moves the wallet to it. */
export function AccountChainProvider({ children }: { children: ReactNode }) {
  const [chainId, setChainId] = useState<AccountChainId>(ACCOUNT_CHAINS[0].id);
  const { chainId: walletChain, isConnected } = useAccount();
  const { switchChain, isPending, error } = useSwitchChain();

  useEffect(() => {
    try {
      const saved = ACCOUNT_CHAINS.find(c => String(c.id) === localStorage.getItem(KEY));
      if (saved) setChainId(saved.id);
    } catch { /* storage blocked */ }
  }, []);

  const choose = useCallback((id: AccountChainId) => {
    setChainId(id);
    try { localStorage.setItem(KEY, String(id)); } catch { /* storage blocked */ }
    if (isConnected && walletChain !== id) switchChain({ chainId: id });
  }, [isConnected, walletChain, switchChain]);

  return (
    <AccountChain.Provider value={{
      chainId, choose, onChain: isConnected && walletChain === chainId, switching: isPending,
      error: error ? `Your wallet did not switch to ${chainById(chainId).name}` : '',
    }}>
      {children}
    </AccountChain.Provider>
  );
}

export function useAccountChain(): Ctx {
  const c = useContext(AccountChain);
  if (!c) throw new Error('useAccountChain must be used inside AccountChainProvider');
  return c;
}
