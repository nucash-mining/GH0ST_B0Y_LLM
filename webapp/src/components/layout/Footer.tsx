'use client';
import { usePathname } from 'next/navigation';

export function Footer() {
  if (usePathname()?.startsWith('/chat')) return null;   // the chat fills the screen
  return (
    <footer className="relative border-t border-ghost-border px-4 py-8 text-center font-mono text-xs italic text-ghost-text/60">
      In memory of GHOST
    </footer>
  );
}
