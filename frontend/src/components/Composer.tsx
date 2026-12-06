import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ImagePlus, Loader2, Shield, Trash2, X } from 'lucide-react';
import { ApiError } from '../api/client';
import { media, posts, type UploadedMedia } from '../api/endpoints';
import { MEDIA_UPLOADS_ENABLED } from '../lib/config';
import { useAuth } from '../auth/AuthContext';
import { uuidv7 } from '../lib/uuidv7';
import { Avatar, ErrorNote } from './ui';
import { t } from '../i18n';

// Exactly the lifetimes the backend accepts (services/postOptions.js); verified over HTTP for normal and anonymous posts.
const LIFETIMES = [['24h', t("24 hours")], ['7d', t("7 days")], ['30d', t("30 days")], ['forever', t("Forever")]] as const;
type Lifetime = (typeof LIFETIMES)[number][0];
const MAX = 5000;

/** Post composer in a compact sheet: fixed header, scrolling body, sticky footer. V1 identity follows the account type. */
export function ComposerSheet({ onClose }: { onClose: () => void }) {
  const { account } = useAuth();
  const qc = useQueryClient();
  const anon = account?.accountType === 'anonymous';
  const [text, setText] = useState('');
  const [lifetime, setLifetime] = useState<Lifetime>(anon ? '7d' : 'forever');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [posted, setPosted] = useState(false);
  const key = useRef(uuidv7()); // one Idempotency-Key per draft: retries never duplicate
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<UploadedMedia | null>(null);
  const [uploading, setUploading] = useState(false);
  async function pickPhoto(file: File | undefined) {
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { setError(new Error(t("Choose a JPEG, PNG or WebP image."))); return; }
    if (file.size > 10 * 1024 * 1024) { setError(new Error(t("Images must be 10 MB or smaller."))); return; }
    setUploading(true); setError(null);
    try { setPhoto((await media.image(file)).media); key.current = uuidv7(); } catch (e) { setError(e); } finally { setUploading(false); }
  }

  const close = () => { if ((text.trim() || photo) && !posted && !confirm(t("Discard this draft?"))) return; onClose(); };
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k); document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = ''; };
  });
  useLayoutEffect(() => { const a = area.current; if (a) { a.style.height = 'auto'; a.style.height = Math.min(a.scrollHeight, window.innerHeight * 0.4) + 'px'; } }, [text]);
  if (!account) return null;
  const p = account.profile;

  async function submit() {
    if ((!text.trim() && !photo) || busy) return;   // text, a photo, or both
    setBusy(true); setError(null);
    try {
      await posts.create({ content: text.trim(), lifetime, postingMode: anon ? 'anonymous' : 'normal', ...(photo ? { mediaId: photo.id } : {}) }, key.current);
      setPosted(true); key.current = uuidv7();
      qc.invalidateQueries({ queryKey: ['feed'] }); qc.invalidateQueries({ queryKey: ['profile-posts'] });
      setTimeout(onClose, 600);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) key.current = uuidv7();
      setError(e);
    } finally { setBusy(false); }
  }

  const left = MAX - text.length;
  return (
    <div className="backdrop" onMouseDown={e => e.target === e.currentTarget && close()}>
      <div className="dialog compose" role="dialog" aria-modal="true" aria-label={t("Create a post")}>
        <div className="compose-head">
          <h2 className="h2" style={{ fontSize: 17 }}>{t("Create a post")}</h2>
          <button className="icon-btn" onClick={close} aria-label={t("Close")}><X size={18} /></button>
        </div>
        <div className="compose-body">
          <div className="row" style={{ marginBottom: 12 }}>
            {anon ? <Avatar author={{ type: 'anonymous', alias: '' }} size={38} /> : <Avatar name={p?.displayName || p?.username} url={p?.avatarUrl} size={38} />}
            <div style={{ minWidth: 0 }}>
              <b style={{ display: 'block', lineHeight: 1.25 }}>{anon ? t("Anonymous post") : (p?.displayName || p?.username)}</b>
              <span className="tiny muted">{anon ? <><Shield size={11} style={{ verticalAlign: -1 }} /> {t("A new alias is assigned by the server")}</> : t("Posting as @{username}", { username: p?.username ?? '' })}</span>
            </div>
          </div>
          <label className="sr-only" htmlFor="compose">{t("Post text")}</label>
          <textarea id="compose" ref={area} className="compose-text" autoFocus maxLength={MAX} value={text}
            placeholder={anon ? t("Say something real — kindly.") : t("What's on your mind?")}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }} />
          <div style={{ margin: '12px 0 4px' }}>
            <div className="tiny strong-muted" style={{ fontWeight: 700, marginBottom: 6 }}>{t("Visible for")}</div>
            <div className="lifetimes" role="radiogroup" aria-label={t("Visible for")}>
              {LIFETIMES.map(([v, l]) => <button key={v} type="button" role="radio" aria-checked={lifetime === v} className={`chip${lifetime === v ? ' brand' : ''}`} onClick={() => setLifetime(v)}>{l}</button>)}
            </div>
            {lifetime !== 'forever' && <p className="hint" style={{ margin: '6px 0 0' }}>{t("Hidden from everyone after {time}. Safety rules and legal holds still apply.", { time: LIFETIMES.find(x => x[0] === lifetime)![1] })}</p>}
          </div>
          {photo && (
            <div className="compose-photo">
              <img src={photo.ownerPreviewUrl ?? photo.url} alt="Selected photo" />
              <button className="icon-btn" aria-label={t("Remove photo")} onClick={() => { setPhoto(null); key.current = uuidv7(); }}><Trash2 size={16} /></button>
              <span className="tiny">{t("Pending safety review: only you can see this photo until it is approved.")}</span>
            </div>
          )}
          {error ? <div style={{ marginTop: 10 }}><ErrorNote error={error} /></div> : null}
          {posted && <div className="note ok" role="status" style={{ marginTop: 10 }}>{t("Posted.")}</div>}
        </div>
        <div className="compose-foot">
          {MEDIA_UPLOADS_ENABLED ? <>
            <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={e => { pickPhoto(e.target.files?.[0]); e.target.value = ''; }} />
            <button className="icon-btn" aria-label={t("Add photo")} disabled={uploading || !!photo} onClick={() => fileInput.current?.click()}>{uploading ? <Loader2 size={18} className="spin" /> : <ImagePlus size={18} />}</button>
          </> : (
            <button className="icon-btn" disabled aria-disabled="true" title={t("Photo uploads open after media safety review is approved")} aria-label={t("Add photo (not available yet)")}><ImagePlus size={18} /></button>
          )}
          <span className={`tiny ${left < 200 ? '' : 'muted'}`} style={left < 200 ? { color: 'var(--warn)' } : undefined} aria-live="polite">{left < 200 ? t("{n} left", { n: left }) : `${text.length}/${MAX}`}</span>
          <span className="tiny muted kbd-hint" style={{ marginLeft: 'auto' }}>Ctrl+Enter</span>
          <button className="btn primary" disabled={(!text.trim() && !photo) || uploading || busy || posted} onClick={submit}>{busy ? t("Publishing…") : t("Publish")}<ArrowRight size={16} /></button>
        </div>
      </div>
    </div>
  );
}
