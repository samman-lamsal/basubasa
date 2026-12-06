import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Bookmark, Clapperboard, Film, Heart, Lock, Plus, Shield, ShieldCheck } from 'lucide-react';
import { reels as reelsApi } from '../api/endpoints';
import type { Reel } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { ComposerSheet } from '../components/Composer';
import { AuthorName, Empty, ErrorNote, PageHead, Spinner } from '../components/ui';
import { compact } from '../lib/time';
import { t } from '../i18n';

// Reels: read feed + reaction/save are live API calls. Uploads stay disabled in source until approval, and media is only
// shown when the API marks it publicly deliverable (human-approved).
function ReelCard({ reel }: { reel: Reel }) {
  const { account } = useAuth();
  const [r, setR] = useState(reel);
  const [error, setError] = useState<string | null>(null);
  async function like() {
    if (!account) return setError(t("Log in to like reels."));
    const prev = r, on = r.myReaction === 'like';
    setR({ ...r, myReaction: on ? null : 'like', likes: Number(r.likes ?? 0) + (on ? -1 : 1) });
    try { await (on ? reelsApi.unreact(r.id) : reelsApi.react(r.id, 'like')); } catch (e: any) { setR(prev); setError(e?.message ?? t("Could not like")); }
  }
  async function save() {
    if (!account) return setError(t("Log in to save reels."));
    const prev = r; setR({ ...r, isSaved: !r.isSaved });
    try { await (prev.isSaved ? reelsApi.unsave(r.id) : reelsApi.save(r.id)); } catch (e: any) { setR(prev); setError(e?.message ?? t("Could not save")); }
  }
  const playable = r.video.mediaUrl && !r.video.mediaRequiresAuth;
  return (
    <article className="reel" aria-label={`Reel${r.caption ? ': ' + r.caption : ''}`}>
      {playable ? <video src={r.video.mediaUrl!} poster={r.thumbnail.mediaUrl ?? undefined} controls playsInline preload="none" />
        : r.thumbnail.mediaUrl ? <img src={r.thumbnail.mediaUrl} alt="" /> : <div style={{ height: '100%', display: 'grid', placeItems: 'center' }}><Film size={40} /></div>}
      {!playable && <span className="chip badge" style={{ background: 'rgba(0,0,0,.55)', color: '#fff', border: 0 }}>{t("Playback unavailable")}</span>}
      <div className="side">
        <button className={r.myReaction === 'like' ? 'on' : ''} aria-pressed={r.myReaction === 'like'} aria-label={t("Like")} onClick={like}><Heart size={19} fill={r.myReaction === 'like' ? 'currentColor' : 'none'} />{compact(r.likes)}</button>
        <button className={r.isSaved ? 'on' : ''} aria-pressed={!!r.isSaved} aria-label={t("Save")} onClick={save}><Bookmark size={19} fill={r.isSaved ? 'currentColor' : 'none'} />{t("Save")}</button>
      </div>
      <div className="caption"><div className="small" style={{ fontWeight: 800 }}><AuthorName author={r.author} /></div>{r.caption && <p className="small" style={{ margin: '4px 0 0' }}>{r.caption}</p>}
        {error && <p className="tiny" style={{ margin: '6px 0 0', color: '#ffd2b8' }} role="alert">{error}</p>}</div>
    </article>
  );
}

export function Reels() {
  const q = useInfiniteQuery({
    queryKey: ['reels'], initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => reelsApi.feed(pageParam),
    getNextPageParam: l => (l.pagination.hasMore ? l.pagination.nextCursor : null),
  });
  const items = q.data?.pages.flatMap(p => p.reels) ?? [];
  return (
    <div>
      <PageHead eyebrow={t("Watch. Feel. Discover.")} title={t("Reels")} lede={t("Short stories that stay with you.")} />
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !items.length ? (
        <div className="reel" style={{ display: 'grid', placeItems: 'center', textAlign: 'center', padding: 28 }}>
          <div className="stack" style={{ alignItems: 'center' }}>
            <Clapperboard size={40} color="#ff9174" />
            <b className="h2" style={{ color: '#fff' }}>{t("No reels yet")}</b>
            <p className="small" style={{ margin: 0, opacity: .8 }}>{t("Short videos appear here once creators can upload and each video passes its safety review.")}</p>
          </div>
        </div>
      ) : (
        <div className="stack" style={{ gap: 18 }}>{items.map(r => <ReelCard key={r.id} reel={r} />)}</div>
      )}
      {q.hasNextPage && <button className="btn block" style={{ marginTop: 14 }} onClick={() => q.fetchNextPage()}>{t("More reels")}</button>}
    </div>
  );
}

/** Concept "Anonymous space": what anonymity means here, and a real anonymous composer for anonymous accounts. */
export function AnonymousSpace() {
  const { account } = useAuth();
  const [composing, setComposing] = useState(false);
  const anon = account?.accountType === 'anonymous';
  return (
    <div>
      <PageHead eyebrow={t("Two ways to be you")} title={t("Anonymous space")} lede={t("A dedicated anonymous account lets you share without a public profile.")}>
        {anon && <button className="btn primary sm" onClick={() => setComposing(true)}><Plus size={15} />{t("New post")}</button>}
      </PageHead>
      <div className="stack">
        <div className="card pad row" style={{ alignItems: 'flex-start', background: 'var(--primary-soft)', borderColor: 'transparent' }}>
          <span className="avatar" style={{ width: 46, height: 46, background: 'var(--primary)', color: '#fff', borderRadius: 14 }}><Shield size={22} /></span>
          <div><b className="h2">{t("One post, one fresh identity")}</b><p className="small strong-muted" style={{ margin: '4px 0 0' }}>{t("Choose 24 hours, 7 days, 30 days or forever. Other people never see your account identity, and aliases can't be linked between posts. Platform safety rules still apply.")}</p></div>
        </div>
        {anon ? (
          <div className="card"><Empty icon={<Shield size={30} />} title={t("Say something real")} text={t("Every anonymous post gets its own alias, assigned by the server.")}>
            <button className="btn primary" onClick={() => setComposing(true)}>{t("Create anonymous post")}</button></Empty></div>
        ) : account ? (
          <div className="card pad stack">
            <b className="h2">{t("Anonymity uses a dedicated anonymous account")}</b>
            <p className="small muted" style={{ margin: 0 }}>{t("Your personal account always posts as you. To post anonymously, use a separate anonymous account: it never has a public profile, and every post it makes gets its own alias.")}</p>
            <div className="note brand small"><Lock size={16} />{t("Your personal account and an anonymous account are never linked publicly.")}</div>
          </div>
        ) : (
          <div className="card pad row between wrap"><span className="small muted">{t("Create an anonymous account to post without a public profile.")}</span><Link className="btn primary sm" to="/register">{t("Get started")}</Link></div>
        )}
        <div className="card pad stack" style={{ gap: 8 }}>
          <div className="row"><ShieldCheck size={18} color="var(--ok)" /><b>{t("Privacy, explained")}</b></div>
          <p className="small muted" style={{ margin: 0 }}>{t("Anonymous means hidden from other users — not untraceable or exempt from the rules. Basubasa still enforces moderation, expiry and legal holds on anonymous posts, and reports work the same way.")}</p>
        </div>
      </div>
      {composing && <ComposerSheet onClose={() => setComposing(false)} />}
    </div>
  );
}
