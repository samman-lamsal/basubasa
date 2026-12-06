import { useEffect, useRef } from 'react';
import { TURNSTILE_SITE_KEY } from '../lib/config';
import { t } from '../i18n';

// T-1 (REVIEW ONLY): Cloudflare Turnstile human verification. Loaded only on pages that use it (sign-up, public
// notice form). The server verifies the token; nothing here is trusted on its own. Tokens are single-use, so callers
// change `resetKey` after a failed submit to get a fresh challenge. Without a site key (local development) it renders
// nothing and the server does not enforce it either.
declare global {
  interface Window { turnstile?: { render: (el: HTMLElement, opts: Record<string, unknown>) => string; remove: (id: string) => void } }
}
const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let scriptPromise: Promise<void> | null = null;
function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (!scriptPromise) scriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SCRIPT_SRC; s.async = true; s.defer = true;
    s.onload = () => resolve(); s.onerror = () => { scriptPromise = null; reject(new Error('turnstile_load_failed')); };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

export const TURNSTILE_ENABLED = !!TURNSTILE_SITE_KEY;

export function Turnstile({ action, onToken, resetKey = 0 }: { action: 'register' | 'notice'; onToken: (token: string | null) => void; resetKey?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!TURNSTILE_ENABLED || !ref.current) return;
    let id: string | null = null; let cancelled = false;
    onToken(null);
    loadScript().then(() => {
      if (cancelled || !ref.current || !window.turnstile) return;
      id = window.turnstile.render(ref.current, {
        sitekey: TURNSTILE_SITE_KEY, action, theme: 'auto',
        callback: (t: string) => onToken(t),
        'expired-callback': () => onToken(null),
        'error-callback': () => onToken(null),
      });
    }).catch(() => onToken(null));
    return () => { cancelled = true; if (id && window.turnstile) window.turnstile.remove(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action, resetKey]);
  if (!TURNSTILE_ENABLED) return null;
  return <div ref={ref} className="turnstile" style={{ minHeight: 65 }} role="group" aria-label={t("Human verification")} />;
}
