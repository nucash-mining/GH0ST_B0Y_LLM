import type { Metadata } from 'next';
import './globals.css';
import { ClientProviders } from './client-providers';
import { Header } from '@/components/layout/Header';
import { Footer } from '@/components/layout/Footer';

export const metadata: Metadata = {
  title: 'GH0ST_B0Y Oracle | Decentralized LLM',
  description: 'EV-LLM Oracle — 7-chain decentralized AI.',
  icons: { icon: '/ghost-icon.png' },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      {process.env.PAGE_CSP && (
        <head>
          <meta httpEquiv="Content-Security-Policy" content={process.env.PAGE_CSP} />
          <meta name="referrer" content="strict-origin-when-cross-origin" />
          {/* A page can't forbid framing by itself, so a framed copy stays blank. */}
          <script dangerouslySetInnerHTML={{ __html: "if(self!==top)document.documentElement.style.display='none'" }} />
        </head>
      )}
      <body className="scan-overlay bg-ghost-black min-h-screen">
        <ClientProviders>
          <Header />
          <main className="pt-16">{children}</main>
          <Footer />
        </ClientProviders>
      </body>
    </html>
  );
}
