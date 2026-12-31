import { NextRequest, NextResponse } from 'next/server';
import { allow, clientIp } from '@/lib/guard';

/**
 * In front of every API route: CORS for the site when it is served from GitHub Pages, and limits.
 * CORS_ORIGINS: comma-separated list of allowed origins, e.g.
 *   https://ghostboy.wattxchange.app,https://nucash-mining.github.io
 * Auth uses bearer tokens, not cookies, so credentials are not allowed.
 */
const allowed = (process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map(o => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

const MAX_BODY = 512 * 1024;
const PER_MINUTE = 600;   // per address, all routes together

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** Why a request is refused before it reaches a route, or null. No route takes files. */
function refuse(req: NextRequest): [string, number] | null {
  if (!allow(`all:${clientIp(req)}`, PER_MINUTE)) return ['Too many requests', 429];
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  if (/multipart\/|octet-stream|^(image|audio|video)\//.test(type)) return ['File uploads are not accepted', 415];
  if (req.headers.has('transfer-encoding') && !req.headers.has('content-length')) return ['Content-Length is required', 411];
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return ['Request is too large', 413];
  return null;
}

/** The public site is FRONTEND_URL. Pages opened on the API's own address (NEXTAUTH_URL) go there. */
function siteRedirect(req: NextRequest): NextResponse | null {
  const site = process.env.FRONTEND_URL, api = process.env.NEXTAUTH_URL;
  if (!site || !api) return null;
  const host = req.headers.get('host');
  if (host !== new URL(api).host || host === new URL(site).host) return null;
  return NextResponse.redirect(new URL(req.nextUrl.pathname.replace(/^\/+/, '/') + req.nextUrl.search, site), 307);
}

export function proxy(req: NextRequest) {
  if (!req.nextUrl.pathname.startsWith('/api/')) return siteRedirect(req) ?? NextResponse.next();
  const headers = corsHeaders(req.headers.get('origin'));

  if (req.method === 'OPTIONS') {
    return new NextResponse(null, { status: 204, headers });
  }
  const no = refuse(req);
  if (no) return NextResponse.json({ error: no[0] }, { status: no[1], headers });

  const res = NextResponse.next();
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

// Files (install scripts, the agent, images) are still served from the API's address.
export const config = { matcher: ['/api/:path*', '/((?!api/|_next/|.*\\.).*)'] };
