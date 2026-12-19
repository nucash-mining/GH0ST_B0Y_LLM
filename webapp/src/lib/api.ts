/**
 * Client-side API access.
 *
 * NEXT_PUBLIC_API_BASE is the VPS API origin (e.g. https://llm-api.wattxchange.app)
 * when the frontend is a static GitHub Pages build. Empty = same origin
 * (local `next dev` / full-stack deploy).
 */
export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE ?? '').replace(/\/$/, '');

const TOKEN_KEY = 'ghostboy.session.token';

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage blocked — session lasts for this page only */
  }
}

export function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

/** fetch() against the API with the bearer token attached. */
export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = getStoredToken();
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
  return fetch(apiUrl(path), { ...init, headers });
}
