import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bookmark, Clock, Flag, MessageCircle, MoreHorizontal, Share2, ThumbsDown, ThumbsUp, Trash2 } from 'lucide-react';
import { posts, reactions, saved } from '../api/endpoints';
import type { Post } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { ago, compact } from '../lib/time';
import { ReportDialog } from './ReportDialog';
import { AuthorName, Avatar } from './ui';
import { t } from '../i18n';

export function PostCard({ post, full = false }: { post: Post; full?: boolean }) {
  const { account } = useAuth();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [p, setP] = useState(post);
  // Fresh server data (refetch after reload, focus or another action) replaces the local copy.
  useEffect(() => { setP(post); }, [post]);
  const [menu, setMenu] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const requireLogin = () => { if (!account) { nav('/login'); return true; } return false; };
  const mine = !!(account?.profile?.username && p.author?.type === 'normal' && p.author.username === account.profile.username);

  // The action (set or clear) is decided BEFORE the optimistic update and passed in, never re-read inside mutationFn:
  // the optimistic state change re-renders the card first, so reading `p` there would invert the request.
  const react = useMutation({
    mutationFn: async ({ r, clear }: { r: 'like' | 'dislike'; clear: boolean }) => (clear ? reactions.clear(p.id) : reactions.set(p.id, r)),
    onMutate: ({ r }) => {
      const prev = p;
      setP(x => {
        const was = x.myReaction ?? null, next = was === r ? null : r;
        const d = (k: 'like' | 'dislike') => (next === k ? 1 : 0) - (was === k ? 1 : 0);
        return { ...x, myReaction: next, likes: Number(x.likes ?? 0) + d('like'), dislikes: Number(x.dislikes ?? 0) + d('dislike') };
      });
      return prev;
    },
    onError: (e: any, _r, prev) => { if (prev) setP(prev); setError(e?.message ?? t("Could not react")); },
  });
  const save = useMutation({
    mutationFn: (unsave: boolean) => (unsave ? saved.unsave(p.id) : saved.save(p.id)),
    onMutate: (unsave: boolean) => setP(x => ({ ...x, isSaved: !unsave })),
    onError: (e: any, unsave: boolean) => { setP(x => ({ ...x, isSaved: unsave })); setError(e?.message ?? t("Could not save")); },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['saved'] }),
  });
  const remove = useMutation({
    mutationFn: () => posts.remove(p.id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['feed'] }); qc.invalidateQueries({ queryKey: ['profile-posts'] }); },
    onError: (e: any) => setError(e?.message ?? t("Could not delete")),
  });
  if (remove.isSuccess) return null;
  // Photo-only post whose photo is not shown yet (still being checked, or not visible to this viewer): other people see
  // nothing rather than an empty card; the author sees a short note.
  const photoPending = !p.content && !(p.mediaUrl && !p.mediaRequiresAuth);
  if (photoPending && !mine) return null;

  const profileHref = p.author?.type === 'normal' && p.author.username ? `/u/${p.author.username}` : undefined;
  const handle = p.author?.type === 'normal' && p.author.username ? `@${p.author.username} · ` : '';
  return (
    <article className="card post">
      <div className="post-head">
        {profileHref ? <Link to={profileHref} aria-label={`Open ${p.author?.type === 'normal' ? p.author.username : ''} profile`}><Avatar author={p.author} /></Link> : <Avatar author={p.author} />}
        <div className="who">
          {profileHref ? <Link to={profileHref}><AuthorName author={p.author} /></Link> : <AuthorName author={p.author} />}
          <div className="sub">{handle}<Link to={`/p/${p.id}`}>{ago(p.createdAt)}</Link>{p.expiresAt && <span className="expiry-inline"> · {t("Ends {time}", { time: ago(p.expiresAt) })}</span>}</div>
        </div>
        {p.expiresAt && <span className="chip gold expiry-chip" title={t("Visible until")}><Clock size={12} />{t("Ends {time}", { time: ago(p.expiresAt) })}</span>}
        <div style={{ position: 'relative' }}>
          <button className="icon-btn" aria-label={t("Post options")} aria-expanded={menu} onClick={() => setMenu(m => !m)}><MoreHorizontal size={18} /></button>
          {menu && (
            <div className="menu" onMouseLeave={() => setMenu(false)}>
              {mine
                ? <button className="danger" onClick={() => { setMenu(false); if (confirm(t("Delete this post?"))) remove.mutate(); }}><Trash2 size={16} />{t("Delete post")}</button>
                : <button onClick={() => { setMenu(false); if (!requireLogin()) setReporting(true); }}><Flag size={16} />{t("Report post")}</button>}
            </div>
          )}
        </div>
      </div>
      {p.content && <PostText id={p.id} text={p.content} full={full} />}
      {photoPending && <p className="small muted" style={{ margin: '8px 0 0' }}>{t("Your photo is being checked. It will appear here, for everyone, once it is approved.")}</p>}
      {p.mediaUrl && !p.mediaRequiresAuth && <PostPhoto src={p.mediaUrl} />}
      <div className="actions">
        <button className={`act${p.myReaction === 'like' ? ' on' : ''}`} aria-pressed={p.myReaction === 'like'} aria-label={t("Like")} onClick={() => !requireLogin() && !react.isPending && react.mutate({ r: 'like', clear: p.myReaction === 'like' })}><ThumbsUp size={17} fill={p.myReaction === 'like' ? 'currentColor' : 'none'} />{compact(p.likes)}</button>
        <button className={`act${p.myReaction === 'dislike' ? ' on' : ''}`} aria-pressed={p.myReaction === 'dislike'} aria-label={t("Dislike")} onClick={() => !requireLogin() && !react.isPending && react.mutate({ r: 'dislike', clear: p.myReaction === 'dislike' })}><ThumbsDown size={17} />{compact(p.dislikes)}</button>
        <Link className="act" to={`/p/${p.id}`} aria-label={t("Comments")}><MessageCircle size={17} />{compact(p.commentCount)}</Link>
        <button className="act" aria-label={t("Share post")} onClick={() => sharePost(p.id, setInfo, setError)}><Share2 size={17} /></button>
        <span style={{ flex: 1 }} />
        <button className={`act${p.isSaved ? ' on-gold' : ''}`} aria-pressed={!!p.isSaved} aria-label={p.isSaved ? t("Unsave") : t("Save")} onClick={() => !requireLogin() && !save.isPending && save.mutate(!!p.isSaved)}><Bookmark size={17} fill={p.isSaved ? 'currentColor' : 'none'} /></button>
      </div>
      {error && <div className="note error small" style={{ marginTop: 8 }} role="alert" onClick={() => setError(null)}>{error}</div>}
      {info && <div className="note ok small" style={{ marginTop: 8 }} role="status">{info}</div>}
      {reporting && <ReportDialog target={{ postId: p.id }} onClose={() => setReporting(false)} />}
    </article>
  );
}

/** Share a post link: the phone's share sheet where available, otherwise copy the link. The link reveals nothing the
 *  post page does not already show (anonymous authors stay anonymous; private posts still need an approved follower). */
async function sharePost(id: string, note: (m: string | null) => void, fail: (m: string | null) => void) {
  const url = `${window.location.origin}/p/${encodeURIComponent(id)}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Basubasa', url }); return; }
    await navigator.clipboard.writeText(url); note(t("Link copied"));
    setTimeout(() => note(null), 2500);
  } catch (e) { if ((e as Error)?.name !== 'AbortError') fail(t("Could not share this post")); }
}

/** Post photo with a shimmering placeholder (same size box) until the image has fully loaded, so the card does not jump
 *  and the photo appears all at once. If the photo cannot be loaded (e.g. removed meanwhile) the box is hidden. */
function PostPhoto({ src }: { src: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  if (state === 'error') return null;
  return (
    <div className={`post-media${state === 'loading' ? ' is-loading' : ''}`} aria-busy={state === 'loading'}>
      {state === 'loading' && <div className="skeleton post-media-ph" aria-hidden />}
      <img src={src} alt="" loading="lazy" decoding="async" onLoad={() => setState('ready')} onError={() => setState('error')}
        style={state === 'loading' ? { position: 'absolute', opacity: 0 } : undefined} />
    </div>
  );
}

/** Long text is cut to 6 lines with "See more" (expands in place), like other platforms; the post page shows it in full. */
function PostText({ id, text, full }: { id: string; text: string; full: boolean }) {
  const ref = useRef<HTMLAnchorElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el || full || open) return;
    const check = () => setLong(el.scrollHeight > el.clientHeight + 2);
    check(); window.addEventListener('resize', check); return () => window.removeEventListener('resize', check);
  }, [text, full, open]);
  const clamp = !full && !open;
  return (
    <div className="post-text">
      <Link ref={ref} to={`/p/${id}`} className={`post-body${clamp ? ' clamp' : ''}`} style={{ display: clamp ? '-webkit-box' : 'block' }}>{text}</Link>
      {!full && long && !open && <button className="linklike see-more" onClick={() => setOpen(true)}>{t("See more")}</button>}
      {!full && open && <button className="linklike see-more" onClick={() => setOpen(false)}>{t("See less")}</button>}
    </div>
  );
}
