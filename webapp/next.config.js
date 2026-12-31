/** @type {import('next').NextConfig} */

// STATIC_EXPORT=1 → frontend-only build for GitHub Pages (see scripts/build-pages.mjs).
// API routes are excluded from that build and served by the VPS (`next start`).
const staticExport = process.env.STATIC_EXPORT === '1';
const basePath = process.env.PAGES_BASE_PATH || ''; // e.g. "/GH0ST_B0Y_LLM" when served from <user>.github.io/<repo>

// Scripts only from this site and the CDN the on-device model loads from. Images only from this site:
// a model answer can't make the browser call another server. No page may frame the site.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''}`,
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:*",
  "frame-src https://verify.walletconnect.com https://verify.walletconnect.org",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://checkout.stripe.com",
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
];

const nextConfig = {
  poweredByHeader: false,
  // Static exports have no server to send headers: the layout puts the policy in the page.
  env: { PAGE_CSP: staticExport ? csp.replace(/; frame-ancestors 'none'$/, '') : '' },
  ...(!staticExport && { headers: async () => [{ source: '/:path*', headers: securityHeaders }] }),
  serverExternalPackages: ['@prisma/client', 'prisma'],
  turbopack: {
    resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json'],
  },
  webpack: (config) => {
    config.externals.push('pino-pretty', 'lokijs', 'encoding');
    return config;
  },
  ...(staticExport && {
    output: 'export',
    trailingSlash: true,
    images: { unoptimized: true },
    basePath,
    assetPrefix: basePath || undefined,
  }),
};

module.exports = nextConfig;
