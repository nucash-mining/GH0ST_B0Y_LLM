/** @type {import('next').NextConfig} */

// STATIC_EXPORT=1 → frontend-only build for GitHub Pages (see scripts/build-pages.mjs).
// API routes are excluded from that build and served by the VPS (`next start`).
const staticExport = process.env.STATIC_EXPORT === '1';
const basePath = process.env.PAGES_BASE_PATH || ''; // e.g. "/GH0ST_B0Y_LLM" when served from <user>.github.io/<repo>

const nextConfig = {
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
