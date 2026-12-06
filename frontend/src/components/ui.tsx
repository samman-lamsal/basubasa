import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Hourglass, Shield, X } from 'lucide-react';
import { ApiError } from '../api/client';
import type { Author } from '../api/types';
import { t } from '../i18n';

/** Official brand asset supplied by the owner (frontend/public/brand/basubasa-logo.png, unmodified). */
export function Logo({ small, wordmark = true }: { small?: boolean; wordmark?: boolean }) {
  return (
    <span className={`brand${small ? ' sm' : ''}`}>
      <img src="/brand/basubasa-logo.png" alt={wordmark ? '' : 'Basubasa'} width={36} height={36} />
      {wordmark && <span>Basubasa</span>}
    </span>
  );
}

function initials(text: string) {
  const parts = text.replace(/^@/, '').split(/[\s_.]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase();
}
function tone(text: string) { let h = 0; for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `t${h % 5}`; }

export function Avatar({ author, name, url, size = 42 }: { author?: Author | null; name?: string | null; url?: string | null; size?: number }) {
  if (author?.type === 'anonymous') {
    return <span className="avatar anon" style={{ width: size, height: size }} aria-hidden><Shield size={size * 0.46} /></span>;
  }
  const label = name ?? (author?.type === 'normal' ? author.displayName || author.username : '') ?? '';
  return (
    <span className={`avatar ${tone(label || '?')}`} style={{ width: size, height: size, fontSize: size * 0.36 }} aria-hidden>
      {(url ?? (author?.type === 'normal' ? author.avatarUrl : null)) ? <img src={(url ?? (author?.type === 'normal' ? author.avatarUrl : null))!} alt="" loading="lazy" /> : initials(label || '?')}
    </span>
  );
}

export const Spinner = () => <div className="spinner" role="status" aria-label={t("Loading")} />;

export function PageHead({ eyebrow, title, accent = '.', lede, children }: { eyebrow: string; title: string; accent?: '.' | '✳'; lede?: string; children?: ReactNode }) {
  return (
    <header className="page-head row between wrap" style={{ alignItems: 'flex-end' }}>
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1 className="title" style={{ marginTop: 6 }}>{title}<span className={accent === '.' ? 'period' : 'mark'}>{accent === '.' ? '.' : ' ✳'}</span></h1>
        {lede && <p className="lede" style={{ margin: '6px 0 0' }}>{lede}</p>}
      </div>
      {children}
    </header>
  );
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  const e = error instanceof ApiError ? error : null;
  if (e?.featureUnavailable) return <FeatureUnavailable />;
  const text = e
    ? e.rateLimited ? t("You are going a bit fast. Please wait a moment and try again.")
      : e.status >= 500 ? t("Something went wrong on our side. Please try again.")
      : e.message
    : t("Network problem. Check your connection.");
  return (
    <div className="note error" role="alert">
      <AlertCircle size={18} /><span style={{ flex: 1 }}>{text}</span>
      {onRetry && <button className="btn sm" onClick={onRetry}>{t("Retry")}</button>}
    </div>
  );
}

export function FeatureUnavailable({ title = t("Coming soon"), text = t("This part of Basubasa is switched off while it finishes its safety review.") }: { title?: string; text?: string }) {
  return <div className="card empty"><Hourglass className="icon" size={30} /><div className="h2">{title}</div><p>{text}</p></div>;
}

export function Empty({ icon, title, text, children }: { icon?: ReactNode; title: string; text?: string; children?: ReactNode }) {
  return <div className="empty"><span className="icon">{icon ?? <Hourglass size={30} />}</span><div className="h2">{title}</div>{text && <p>{text}</p>}{children}</div>;
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k); document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = ''; };
  }, [onClose]);
  // Rendered at the top of the page (portal) so a dialog opened inside the sidebar or any transformed/blurred area is
  // never clipped or drawn behind the page; it always covers the whole screen.
  return createPortal(
    <div className="backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="row between" style={{ marginBottom: 14, paddingBottom: 14, borderBottom: '1px solid var(--border)' }}>
          <h2 className="h2" style={{ fontSize: 19 }}>{title}</h2>
          <button className="round" style={{ width: 36, height: 36 }} onClick={onClose} aria-label={t("Close")}><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function AuthorName({ author }: { author: Author | null }) {
  if (!author) return <span className="name muted">{t("Unavailable")}</span>;
  if (author.type === 'anonymous') return <span className="name">{author.alias}<span className="chip anon"><Shield size={11} />{t("Anonymous")}</span></span>;
  return <span className="name">{author.displayName || author.username}</span>;
}

/** Light/dark with system default; persisted per device; one shared store for every component. */
type Theme = 'light' | 'dark' | 'system';
const themeListeners = new Set<() => void>();
let themePref: Theme = (localStorage.getItem('bb.theme') as Theme | null) ?? 'system';
const mq = matchMedia('(prefers-color-scheme: dark)');
const resolveTheme = () => (themePref === 'system' ? (mq.matches ? 'dark' : 'light') : themePref);
function applyTheme() { document.documentElement.dataset.theme = resolveTheme(); themeListeners.forEach(l => l()); }
mq.addEventListener('change', applyTheme); applyTheme();
export function useTheme() {
  const [, force] = useState(0);
  useEffect(() => { const l = () => force(n => n + 1); themeListeners.add(l); return () => { themeListeners.delete(l); }; }, []);
  const setTheme = (t: Theme) => { themePref = t; t === 'system' ? localStorage.removeItem('bb.theme') : localStorage.setItem('bb.theme', t); applyTheme(); };
  return { theme: themePref, resolved: resolveTheme() as 'light' | 'dark', setTheme };
}
