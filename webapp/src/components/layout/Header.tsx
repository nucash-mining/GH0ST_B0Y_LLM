'use client';
import { apiFetch } from '@/lib/api';
import Link from 'next/link';
import { useSession, signOut } from '@/lib/client-session';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Menu, X } from 'lucide-react';
import { formatTokens } from '@/lib/utils';

export function Header() {
  const { data: session } = useSession();
  const [balance, setBalance] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const pathname = usePathname();
  useEffect(() => setMenuOpen(false), [pathname]);

  const links: { href: string; label: string; auth?: boolean }[] = [
    { href: '/chat', label: 'Chat' },
    { href: '/pricing', label: 'Pricing' },
    { href: '/stats', label: 'Stats' },
    { href: '/explorer', label: 'Explorer' },
    { href: '/run-a-node', label: 'Mine' },
    { href: '/node-program', label: 'Nodes' },
    { href: '/contribute', label: 'Contribute' },
    { href: '/docs/hosting', label: 'Docs' },
    { href: '/dashboard', label: 'Dashboard', auth: true },
    { href: '/vault', label: 'Vault', auth: true },
    { href: '/account', label: 'Account', auth: true },
  ];

  useEffect(() => {
    if (!session) return;
    apiFetch('/api/user/balance')
      .then(r => r.json())
      .then(d => setBalance(d.balance));
  }, [session]);

  return (
    <header className="fixed top-0 left-0 right-0 z-50 border-b border-ghost-border bg-ghost-black/80 backdrop-blur-md">
      <div className="max-w-7xl mx-auto px-4 h-16 flex items-center justify-between">
        <Link href="/" className="flex items-center gap-3 group">
          <span className="text-ghost-cyan text-xl font-mono font-bold animate-flicker group-hover:text-shadow-[0_0_10px_#00f5ff]">
            𝔾ℍ𝟘𝕊𝕋_𝔹𝟘𝕐
          </span>
          <span className="text-ghost-muted text-xs font-mono hidden sm:block">EV-LLM ORACLE</span>
        </Link>

        <nav className="hidden lg:flex items-center gap-5 text-sm font-mono text-ghost-text">
          <Link href="/chat" className="hover:text-ghost-cyan transition-colors">Chat</Link>
          <Link href="/pricing" className="hover:text-ghost-cyan transition-colors">Pricing</Link>
          <Link href="/stats" className="hover:text-ghost-cyan transition-colors text-ghost-cyan/70">Stats</Link>
          <Link href="/explorer" className="hover:text-ghost-purple transition-colors text-ghost-purple/70">Explorer</Link>
          <Link href="/run-a-node" className="hover:text-ghost-green transition-colors text-ghost-green/70">Mine</Link>
          <Link href="/node-program" className="hover:text-ghost-purple transition-colors text-ghost-purple/70">Nodes</Link>
          <Link href="/contribute" className="hover:text-ghost-green transition-colors text-ghost-green/70">Contribute</Link>
          <Link href="/docs/hosting" className="hover:text-ghost-cyan transition-colors text-ghost-muted">Docs</Link>
          {session && (
            <>
              <Link href="/dashboard" className="hover:text-ghost-cyan transition-colors">Dashboard</Link>
              <Link href="/vault" className="hover:text-ghost-purple transition-colors">Vault</Link>
              <Link href="/account" className="hover:text-ghost-cyan transition-colors">Account</Link>
            </>
          )}
        </nav>

        <div className="flex items-center gap-3">
          <button type="button" onClick={() => setMenuOpen(o => !o)} aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={menuOpen} className="lg:hidden text-ghost-muted hover:text-ghost-cyan p-1">
            {menuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
          {session && balance !== null && (
            <div className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 bg-ghost-card border border-ghost-cyan/20 rounded-lg">
              <span className="w-1.5 h-1.5 rounded-full bg-ghost-cyan animate-pulse" />
              <span className="text-xs font-mono text-ghost-cyan">{formatTokens(balance)} tkn</span>
            </div>
          )}
          {session ? (
            <button
              onClick={() => signOut()}
              className="text-xs font-mono text-ghost-muted hover:text-ghost-red transition-colors"
            >
              sign out
            </button>
          ) : (
            <ConnectButton />
          )}
        </div>
      </div>
      {menuOpen && (
        <nav className="lg:hidden border-t border-ghost-border bg-ghost-black/95 px-4 py-3 grid grid-cols-2 gap-1 font-mono text-sm">
          {links.filter(l => !l.auth || session).map(l => (
            <Link key={l.href} href={l.href}
              className={`px-3 py-2 rounded-lg ${pathname?.startsWith(l.href) ? 'text-ghost-cyan bg-ghost-cyan/10' : 'text-ghost-text hover:bg-ghost-card'}`}>
              {l.label}
            </Link>
          ))}
        </nav>
      )}
    </header>
  );
}
