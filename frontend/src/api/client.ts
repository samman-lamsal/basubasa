import { uuidv7 } from '../lib/uuidv7';

// Same-origin '/api' in production (nginx), local staging URL in development (.env.development).
export const API_BASE: string = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '/api';

/** Error envelope {success:false, error, code?}. Branch on status/code, never on the human text. */
export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public body?: unknown) { super(message); }
  /** Route not mounted (feature flag off) or explicitly disabled by the server. */
  get featureUnavailable() { return (this.status === 404 && this.message === 'API endpoint not found') || this.status === 503; }
  get rateLimited() { return this.status === 429; }
}

// Tokens: the access token lives in memory only (per tab). The rotating refresh token lives in localStorage so every tab
// of this browser shares one sign-in (open basubasa.com in a new tab and you are still signed in), until you sign out or
// the session expires. A refresh token is valid exactly once, so tabs never use it at the same time: renewals are
// serialised across tabs with the Web Locks API, and each renewal reads the newest token inside the lock. Signing out in
// one tab removes the token and the other tabs follow (storage event).
const REFRESH_KEY = 'bb.rt';
const store = {
  get: () => { try { return localStorage.getItem(REFRESH_KEY); } catch { return null; } },
  set: (v: string) => { try { localStorage.setItem(REFRESH_KEY, v); } catch { /* storage blocked: this tab only */ } },
  del: () => { try { localStorage.removeItem(REFRESH_KEY); sessionStorage.removeItem(REFRESH_KEY); } catch { /* ignore */ } },
};
// One-time move from the old per-tab storage, so people already signed in stay signed in after this update.
try {
  const legacy = sessionStorage.getItem(REFRESH_KEY);
  if (legacy) { if (!localStorage.getItem(REFRESH_KEY)) localStorage.setItem(REFRESH_KEY, legacy); sessionStorage.removeItem(REFRESH_KEY); }
} catch { /* storage unavailable */ }
let accessToken: string | null = null;
let refreshInFlight: Promise<boolean> | null = null;
const listeners = new Set<(signedIn: boolean) => void>();

export const tokens = {
  set(access: string, refresh: string) { accessToken = access; store.set(refresh); },
  clear() { accessToken = null; store.del(); listeners.forEach(l => l(false)); },
  refreshToken: () => store.get(),
  hasSession: () => !!(accessToken || store.get()),
  onChange(l: (signedIn: boolean) => void) { listeners.add(l); return () => listeners.delete(l); },
};

// Another tab signed out (token removed): sign this tab out too, so all tabs stay consistent.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', e => {
    if (e.key !== REFRESH_KEY) return;
    if (!e.newValue) { accessToken = null; listeners.forEach(l => l(false)); }      // signed out in another tab
    else if (!e.oldValue) listeners.forEach(l => l(true));                          // signed in in another tab
  });
}

async function raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { Accept: 'application/json', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (accessToken) h.Authorization = `Bearer ${accessToken}`;
  // same-origin (was omit): Basubasa sets no cookies and authenticates with the Bearer header, so this only lets an
  // edge cookie for THIS origin through (e.g. Cloudflare Access on the private staging host). Never 'include'.
  const res = await fetch(API_BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  let data: any = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  return { res, data };
}

/** Single-flight refresh (per tab) inside a cross-tab lock: rotation means a refresh token is valid exactly once. */
async function renewOnce(): Promise<boolean> {
  const rt = store.get();                 // newest token, read inside the lock (another tab may have just rotated it)
  if (!rt) return false;
  const saved = accessToken; accessToken = null;
  const { res, data } = await raw('POST', '/auth/refresh', { refreshToken: rt });
  if (res.ok && data?.accessToken && data?.refreshToken) { tokens.set(data.accessToken, data.refreshToken); return true; }
  accessToken = saved;
  // Only sign out if the token we used is still the current one (never because of a token another tab already replaced).
  if ((res.status === 401 || res.status === 400) && store.get() === rt) tokens.clear();
  return false;
}

export function refreshSession(): Promise<boolean> {
  if (!store.get()) return Promise.resolve(false);
  refreshInFlight ??= (async () => {
    try {
      const locks = (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined);
      return locks ? await locks.request('bb-refresh', renewOnce) : await renewOnce();
    } finally { refreshInFlight = null; }
  })();
  return refreshInFlight;
}

export interface CallOptions { idempotent?: boolean | string; noRetry?: boolean }

export async function api<T = any>(method: string, path: string, body?: unknown, opts: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.idempotent) headers['Idempotency-Key'] = typeof opts.idempotent === 'string' ? opts.idempotent : uuidv7();
  if (!accessToken && tokens.refreshToken() && !path.startsWith('/auth/')) await refreshSession();
  let { res, data } = await raw(method, path, body, headers);
  if (res.status === 401 && !opts.noRetry && tokens.refreshToken() && !path.startsWith('/auth/')) {
    if (await refreshSession()) ({ res, data } = await raw(method, path, body, headers));
  }
  if (!res.ok || data?.success === false) {
    const msg = typeof data?.error === 'string' ? data.error : res.status === 429 ? 'Too many requests. Please wait a moment.' : `Request failed (${res.status})`;
    throw new ApiError(res.status, msg, data?.code, data);
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b?: unknown, o?: CallOptions) => api<T>('POST', p, b ?? {}, o);
export const patch = <T = any>(p: string, b?: unknown) => api<T>('PATCH', p, b ?? {});
export const del = <T = any>(p: string, b?: unknown) => api<T>('DELETE', p, b);
export const put = <T = any>(p: string, b?: unknown) => api<T>('PUT', p, b ?? {});

/** Authenticated binary download (e.g. GDPR export attachment). Same refresh behaviour as api(). */
export async function apiBlob(path: string): Promise<{ blob: Blob; filename: string }> {
  if (!accessToken && tokens.refreshToken()) await refreshSession();
  const go = () => fetch(API_BASE + path, { headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {}, credentials: 'same-origin' });
  let res = await go();
  if (res.status === 401 && tokens.refreshToken() && await refreshSession()) res = await go();
  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try { const d = await res.json(); if (typeof d?.error === 'string') msg = d.error; } catch { /* not JSON */ }
    throw new ApiError(res.status, msg);
  }
  const cd = res.headers.get('Content-Disposition') ?? '';
  const filename = /filename="([^"]+)"/.exec(cd)?.[1] ?? 'basubasa-export.json';
  return { blob: await res.blob(), filename };
}

/** Authenticated multipart upload (media routes). Never sets Content-Type manually: the browser adds the boundary. */
export async function apiForm<T = any>(path: string, form: FormData): Promise<T> {
  if (!accessToken && tokens.refreshToken()) await refreshSession();
  const go = () => fetch(API_BASE + path, { method: 'POST', body: form, headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {}, credentials: 'same-origin' });
  let res = await go();
  if (res.status === 401 && tokens.refreshToken() && await refreshSession()) res = await go();
  let data: any = null; try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok || data?.success === false) throw new ApiError(res.status, typeof data?.error === 'string' ? data.error : `Upload failed (${res.status})`, data?.code, data);
  return data as T;
}
