'use client';
import ReactMarkdown from 'react-markdown';

/**
 * Model answers are untrusted text. Raw HTML is dropped, images are never loaded (loading one would
 * tell its server what the chat said), and links open only when clicked, with their address shown.
 */
export function SafeMarkdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      className="prose prose-invert prose-sm max-w-none prose-pre:bg-ghost-darker"
      skipHtml
      components={{
        img: ({ alt }) => <span className="text-ghost-text/60">[image{alt ? `: ${alt}` : ''}]</span>,
        a: ({ href, children }) => {
          let host = '';
          try { const u = new URL(href ?? ''); if (u.protocol === 'https:' || u.protocol === 'http:') host = u.host; } catch { /* not a web address */ }
          if (!host) return <span>{children}</span>;
          return <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-ghost-cyan underline">{children} <span className="text-ghost-text/60">({host})</span></a>;
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
