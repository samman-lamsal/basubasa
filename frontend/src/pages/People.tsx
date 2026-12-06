import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Bell, Settings, CalendarDays, Check, CheckCheck, Clapperboard, Heart, ImageIcon, Lock, MessageCircle, Search as SearchIcon, Sparkles, ThumbsDown, UserPlus, X } from 'lucide-react';
import { ApiError } from '../api/client';
import { blocks, follows, notifications as notesApi, posts as postsApi, profiles, search } from '../api/endpoints';
import type { FollowPerson, Notification } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { PostCard } from '../components/PostCard';
import { AuthorName, Avatar, Dialog, Empty, ErrorNote, PageHead, Spinner } from '../components/ui';
import { ago, compact } from '../lib/time';
import { PostList } from './Feed';
import { CropDialog, useProfilePhotoPicker } from '../components/ProfilePhotoEditor';
import { locale, t } from '../i18n';

export function ProfilePage() {
  const { username = '' } = useParams();
  const { account } = useAuth();
  const qc = useQueryClient();
  const nav = useNavigate();
  const prof = useQuery({ queryKey: ['profile', username], queryFn: () => profiles.get(username) });
  const p = prof.data?.profile;
  const mine = !!(account && p && p.accountId === account.id);
  const status = useQuery({ queryKey: ['follow-status', p?.accountId], queryFn: () => follows.status(p!.accountId), enabled: !!(account && p && !mine) });
  const [error, setError] = useState<unknown>(null);
  const toggle = useMutation({
    mutationFn: () => (status.data?.following || status.data?.requested ? follows.unfollow(p!.accountId) : follows.follow(p!.accountId)),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['follow-status', p?.accountId] }); qc.invalidateQueries({ queryKey: ['profile', username] }); },
    onError: setError,
  });
  const block = useMutation({ mutationFn: () => blocks.block(p!.accountId), onSuccess: () => nav('/'), onError: setError });

  if (prof.isPending) return <Spinner />;
  if (prof.isError) return prof.error instanceof ApiError && prof.error.status === 404
    ? <div className="card"><Empty title={t("Profile not found")} text={t("This account doesn't exist or isn't available.")} /></div>
    : <ErrorNote error={prof.error} onRetry={() => prof.refetch()} />;
  const s = status.data;
  const followLabel = s?.following ? t("Following") : s?.requested ? t("Requested") : p!.isPrivate ? t("Request to follow") : t("Follow");
  const locked = p!.isPrivate && !mine && !s?.following;

  return (
    <div>
      <section className="card" style={{ overflow: 'hidden', marginBottom: 18 }}>
        <div className="cover" aria-hidden />
        <div className="profile-head stack" style={{ gap: 10 }}>
          <div className="row between" style={{ alignItems: 'flex-end' }}>
            {mine && account?.accountType === 'normal' ? <OwnAvatar name={p!.displayName || p!.username} url={p!.avatarUrl} /> : <Avatar name={p!.displayName || p!.username} url={p!.avatarUrl} size={92} />}
            {account && (mine
              ? <div className="row"><Link className="btn sm" to="/settings/profile">{t("Edit profile")}</Link>
                  <Link className="icon-btn" to="/settings" aria-label={t("Settings")} title={t("Settings")}><Settings size={18} /></Link></div>
              : <div className="row">
                  <button className={`btn sm ${s?.following || s?.requested ? 'soft' : 'primary'}`} disabled={toggle.isPending || status.isPending} onClick={() => toggle.mutate()}>
                    {s?.following ? <Check size={15} /> : <UserPlus size={15} />}{followLabel}</button>
                  <button className="icon-btn" title={t("Block")} aria-label={`Block @${p!.username}`} onClick={() => confirm(`Block @${p!.username}? You won't see each other's posts or be able to interact.`) && block.mutate()}><Ban size={18} /></button>
                </div>)}
          </div>
          <div>
            <h1 className="title" style={{ fontSize: 26 }}>{p!.displayName || p!.username}{p!.isPrivate && <Lock size={17} style={{ marginLeft: 8, verticalAlign: 0 }} aria-label={t("Private account")} />}</h1>
            <div className="small muted">@{p!.username}</div>
          </div>
          {p!.bio && <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{p!.bio}</p>}
          <div className="stats">
            <span><b>{compact(p!.counts.posts)}</b> {t("Posts")}</span>
            <Link to={`/u/${p!.username}/followers`}><b>{compact(p!.counts.followers)}</b> {t("Followers")}</Link>
            <Link to={`/u/${p!.username}/following`}><b>{compact(p!.counts.following)}</b> {t("Following")}</Link>
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            <span className="chip"><CalendarDays size={12} />{t("Joined {date}", { date: new Date(p!.joinedAt).toLocaleDateString(locale(), { month: 'long', year: 'numeric' }) })}</span>
            {mine && <Link className="chip brand" to="/follow-requests">{t("Follow requests")}</Link>}
          </div>
          <ErrorNote error={error} />
        </div>
      </section>
      <div className="tabs" role="tablist"><button role="tab" aria-selected>{t("Posts")}</button></div>
      {(locked
        ? <div className="card"><Empty icon={<Lock size={30} />} title={t("This account is private")} text={t("Follow this account to see their posts.")} /></div>
        // The profile-posts route omits per-post authors (all posts are this profile's normal posts; anonymous posts
        // are never listed on a profile), so attach the page-level profile as the author.
        : <PostList queryKey={['profile-posts', username]} fetchPage={async c => {
            const r = await profiles.posts(username, c);
            return { ...r, posts: r.posts.map(x => ({ ...x, author: x.author ?? { type: 'normal' as const, username: r.profile.username ?? username, displayName: r.profile.displayName ?? null, avatarUrl: r.profile.avatarUrl ?? null } })) };
          }}
            empty={<Empty icon={<ImageIcon size={30} />} title={mine ? t("Your story starts here") : t("No posts yet")} text={mine ? t("Posts you create appear on your profile. Anonymous posts stay separate.") : undefined} />} />)}
    </div>
  );
}

export function FollowList({ kind }: { kind: 'followers' | 'following' }) {
  const { username = '' } = useParams();
  const prof = useQuery({ queryKey: ['profile', username], queryFn: () => profiles.get(username) });
  const id = prof.data?.profile.accountId;
  const q = useInfiniteQuery({
    queryKey: [kind, id], enabled: !!id, initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const r = kind === 'followers' ? await follows.followers(id!, pageParam) : await follows.following(id!, pageParam);
      return { people: 'followers' in r ? r.followers : r.following, pagination: r.pagination };
    },
    getNextPageParam: l => (l.pagination.hasMore ? l.pagination.nextCursor : null),
  });
  const people = q.data?.pages.flatMap(p => p.people) ?? [];
  return (
    <div>
      <PageHead eyebrow={`@${username}`} title={kind === 'followers' ? t("Followers") : t("Following")} />
      {prof.isError ? <ErrorNote error={prof.error} /> : q.isError ? <ErrorNote error={q.error} /> : q.isPending ? <Spinner /> :
        people.length === 0 ? <div className="card"><Empty title={kind === 'followers' ? t("No followers yet") : t("Not following anyone yet")} /></div> :
          <div className="card list">{people.map(p => <PersonRow key={p.username} p={p} />)}</div>}
      {q.hasNextPage && <button className="btn block" style={{ marginTop: 12 }} onClick={() => q.fetchNextPage()}>{t("Show more")}</button>}
    </div>
  );
}

function PersonRow({ p, right }: { p: FollowPerson & { bio?: string | null }; right?: React.ReactNode }) {
  return (
    <div>
      <Link to={`/u/${p.username}`}><Avatar name={p.displayName || p.username} url={p.avatarUrl} /></Link>
      <Link to={`/u/${p.username}`} style={{ flex: 1, minWidth: 0 }}>
        <b style={{ display: 'block' }}>{p.displayName || p.username}</b>
        <span className="small muted">@{p.username}{p.bio ? ` · ${p.bio}` : ''}</span>
      </Link>
      {right}
    </div>
  );
}

export function FollowRequests() {
  const qc = useQueryClient();
  const incoming = useQuery({ queryKey: ['requests', 'in'], queryFn: follows.incoming });
  const outgoing = useQuery({ queryKey: ['requests', 'out'], queryFn: follows.outgoing });
  const act = useMutation({
    mutationFn: ({ id, accept }: { id: string; accept: boolean }) => (accept ? follows.accept(id) : follows.decline(id)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['requests'] }),
  });
  return (
    <div className="stack">
      <PageHead eyebrow={t("Your circle")} title={t("Follow requests")} lede={t("Private accounts approve every follower.")} />
      <b className="h2">{t("Received")}</b>
      {incoming.isPending ? <Spinner /> : incoming.isError ? <ErrorNote error={incoming.error} /> : !incoming.data.requests.length
        ? <div className="card"><Empty title={t("No pending requests")} text={t("When your account is private, requests appear here.")} /></div>
        : <div className="card list">{incoming.data.requests.map(r => <PersonRow key={r.username} p={r} right={<div className="row">
            <button className="btn sm primary" onClick={() => act.mutate({ id: r.accountId!, accept: true })}>{t("Accept")}</button>
            <button className="icon-btn" aria-label={`Decline @${r.username}`} onClick={() => act.mutate({ id: r.accountId!, accept: false })}><X size={18} /></button></div>} />)}</div>}
      <b className="h2">{t("Sent")}</b>
      {outgoing.isPending ? <Spinner /> : outgoing.isError ? <ErrorNote error={outgoing.error} /> : !outgoing.data.requests.length
        ? <p className="muted small" style={{ margin: 0 }}>{t("No sent requests.")}</p>
        : <div className="card list">{outgoing.data.requests.map(r => <PersonRow key={r.username} p={r} right={<span className="chip">{t("Pending")} · {ago(r.createdAt)}</span>} />)}</div>}
      <ErrorNote error={act.error} />
    </div>
  );
}

export function Explore() {
  const [params, setParams] = useSearchParams();
  const term = params.get('q') ?? '';
  const [input, setInput] = useState(term);
  const enabled = term.trim().length >= 2;
  const q = useQuery({ queryKey: ['search', term], queryFn: () => search(term.trim()), enabled });
  const go = (t: string) => { setInput(t); setParams(t.trim() ? { q: t.trim() } : {}); };
  return (
    <div>
      <PageHead eyebrow={t("So much to discover")} title={t("Explore your world")} lede={t("Follow your curiosity. Find the things that feel like you.")} />
      <form className="search-pill" style={{ maxWidth: 'none', marginBottom: 16, height: 48 }} role="search" onSubmit={e => { e.preventDefault(); go(input); }}>
        <SearchIcon size={18} /><input placeholder={t("Search people and posts")} maxLength={256} value={input} onChange={e => setInput(e.target.value)} aria-label={t("Search people and posts")} />
        {term && <button type="button" className="icon-btn" aria-label={t("Clear search")} onClick={() => go('')}><X size={16} /></button>}
      </form>
      {!enabled ? (
        <div className="stack" style={{ gap: 16 }}>
          <PhotoGrid fallback={
            <div className="hero" style={{ backgroundImage: 'url(/art/golden-landscape.svg)' }}>
              <div><div className="eyebrow">{t("The world is bigger together")}</div><h2>{t("Different stories.")}<br />{t("Shared moments.")}</h2><p className="small" style={{ margin: '6px 0 0', opacity: .9 }}>{t("Explore people, places and ideas from everywhere.")}</p></div>
            </div>} />
          {term && term.trim().length < 2 && <p className="hint">{t("Type at least 2 characters.")}</p>}
        </div>
      ) : q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : (
        <div className="stack">
          {q.data.people.length > 0 && <><b className="h2">{t("People")}</b><div className="card list">{q.data.people.map(p => <PersonRow key={p.username} p={p} right={p.isFollowing ? <span className="chip brand">{t("Following")}</span> : null} />)}</div></>}
          {q.data.posts.length > 0 && <><b className="h2">{t("Posts")}</b><div className="feed">{q.data.posts.map(p => <PostCard key={p.id} post={p} />)}</div></>}
          {!q.data.people.length && !q.data.posts.length && <div className="card"><Empty icon={<Sparkles size={30} />} title={t("Nothing for “{term}” yet", { term })} text={t("Try another word, or be the first to post about it.")} /></div>}
        </div>
      )}
    </div>
  );
}

const NOTE_TEXT: Record<string, [React.ReactNode, string]> = {
  follow: [<UserPlus size={15} />, t("started following you")],
  comment: [<MessageCircle size={15} />, t("commented on your post")],
  reply: [<MessageCircle size={15} />, t("replied to your comment")],
  like: [<Heart size={15} />, t("liked your post")],
  dislike: [<ThumbsDown size={15} />, t("disliked your post")],
};

export function Notifications() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const q = useInfiniteQuery({
    queryKey: ['notifications'], initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => notesApi.list(pageParam),
    getNextPageParam: l => (l.pagination.hasMore ? l.pagination.nextCursor : null),
  });
  const readAll = useMutation({ mutationFn: notesApi.readAll, onSuccess: () => { qc.invalidateQueries({ queryKey: ['notifications'] }); qc.invalidateQueries({ queryKey: ['unread'] }); } });
  const open = (n: Notification) => {
    if (!n.isRead) notesApi.read(n.id).then(() => { qc.invalidateQueries({ queryKey: ['unread'] }); qc.invalidateQueries({ queryKey: ['notifications'] }); }).catch(() => {});
    if (n.postId) nav(`/p/${n.postId}`); else if (n.actor?.type === 'normal' && n.actor.username) nav(`/u/${n.actor.username}`);
  };
  const items = q.data?.pages.flatMap(p => p.notifications) ?? [];
  return (
    <div>
      <PageHead eyebrow={t("What you missed")} title={t("Notifications")}>
        <button className="btn sm soft" onClick={() => readAll.mutate()} disabled={!items.some(n => !n.isRead)}><CheckCheck size={15} />{t("Mark all read")}</button>
      </PageHead>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !items.length ? <div className="card"><Empty icon={<Bell size={30} />} title={t("You're all caught up")} /></div> : (
        <div className="card list">{items.map(n => {
          const [icon, text] = NOTE_TEXT[n.type] ?? [<Bell size={15} />, 'sent you a notification'];
          return (
            <button key={n.id} className={n.isRead ? '' : 'unread'} onClick={() => open(n)}>
              <Avatar author={n.actor} size={40} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="row wrap" style={{ gap: 6 }}><AuthorName author={n.actor} /><span className="muted">{text}</span></div>
                <div className="tiny muted row" style={{ gap: 5 }}>{icon}{ago(n.createdAt)}</div>
              </div>
              {!n.isRead && <span style={{ width: 9, height: 9, borderRadius: 9, background: 'var(--primary)' }} aria-label={t("Unread")} />}
            </button>
          );
        })}</div>
      )}
      {q.hasNextPage && <button className="btn block" style={{ marginTop: 12 }} onClick={() => q.fetchNextPage()}>{t("Show more")}</button>}
    </div>
  );
}

/** Profile entry: normal accounts go to their profile (D30 username); anonymous accounts to their anonymous space. */
export function Me() {
  const { account } = useAuth();
  if (!account) return null;
  if (account.accountType === 'anonymous') return <Navigate to="/anonymous" replace />;
  if (account.profile?.username) return <Navigate to={`/u/${account.profile.username}`} replace />;
  return <div className="card"><Empty icon={<Clapperboard size={30} />} title={t("Profile unavailable")} text={t("We couldn't load your profile. Try logging in again.")} /></div>;
}

/** Your own profile photo: click for "See profile picture" / "Choose profile picture" (opens your files, then crop). */
function OwnAvatar({ name, url }: { name: string; url: string | null }) {
  const [menu, setMenu] = useState(false);
  const [view, setView] = useState(false);
  const pick = useProfilePhotoPicker();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {   // close the menu on a tap/click outside it, or Escape
    if (!menu) return;
    const out = (e: MouseEvent | TouchEvent) => { if (box.current && !box.current.contains(e.target as Node)) setMenu(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('mousedown', out); document.addEventListener('touchstart', out); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', out); document.removeEventListener('touchstart', out); document.removeEventListener('keydown', esc); };
  }, [menu]);
  return (
    <div ref={box} style={{ position: 'relative' }}>
      {pick.picker}
      <button aria-label={t("Profile picture options")} aria-expanded={menu} onClick={() => setMenu(m => !m)}
        style={{ padding: 0, border: 0, background: 'none', cursor: 'pointer', borderRadius: '50%' }}><Avatar name={name} url={url} size={92} /></button>
      {menu && (
        <div className="card" role="menu" style={{ position: 'absolute', top: 98, left: 0, zIndex: 20, padding: 6, minWidth: 220, boxShadow: '0 8px 24px rgba(0,0,0,.35)' }}>
          {url && <button role="menuitem" className="btn ghost block" style={{ justifyContent: 'flex-start' }} onClick={() => { setMenu(false); setView(true); }}>{t("See profile picture")}</button>}
          <button role="menuitem" className="btn ghost block" style={{ justifyContent: 'flex-start' }} onClick={() => { setMenu(false); pick.open(); }}>{t("Choose profile picture")}</button>
        </div>
      )}
      {pick.note && <div className="note small" style={{ marginTop: 8, maxWidth: 320 }}>{pick.note}</div>}
      {view && url && <Dialog title={t("Profile picture")} onClose={() => setView(false)}><img src={url} alt="Your profile picture" style={{ width: '100%', maxWidth: 420, borderRadius: 12, display: 'block', margin: '0 auto' }} /></Dialog>}
      {pick.file && <CropDialog file={pick.file} onClose={pick.close} onDone={pick.setNote} />}
    </div>
  );
}

/** Instagram-style grid of the latest photo posts. Built from the normal feed, so it only ever contains photos that passed
 *  review and that this viewer may see (private accounts, removed or pending photos are never included). */
function PhotoGrid({ fallback }: { fallback: React.ReactNode }) {
  const q = useInfiniteQuery({
    queryKey: ['explore-photos'], initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => postsApi.feed('recent', pageParam),
    getNextPageParam: l => (l.pagination?.hasMore ? l.pagination.nextCursor : null),
  });
  const photos = (q.data?.pages.flatMap(p => p.posts) ?? []).filter(p => p.mediaUrl && !p.mediaRequiresAuth);
  // Keep loading feed pages in the background until there are enough photos to fill the grid.
  useEffect(() => {
    if (q.hasNextPage && !q.isFetchingNextPage && photos.length < 12 && (q.data?.pages.length ?? 0) < 6) q.fetchNextPage();
  }, [q.hasNextPage, q.isFetchingNextPage, photos.length, q.data?.pages.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (q.isPending) return <div className="photo-grid" aria-busy="true">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skeleton photo-cell" />)}</div>;
  if (!photos.length) return <>{fallback}</>;
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="row between"><b className="h2">{t("Latest photos")}</b><span className="tiny muted">{t("Tap a photo to open the post")}</span></div>
      <div className="photo-grid">{photos.map(p => (
        <Link key={p.id} to={`/p/${p.id}`} className="photo-cell" aria-label={p.content ? `Open post: ${p.content.slice(0, 60)}` : t("Open photo post")}>
          <GridImg src={p.mediaUrl!} />
        </Link>
      ))}</div>
      {q.hasNextPage && <button className="btn block" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>{q.isFetchingNextPage ? t("Loading…") : t("Show more")}</button>}
    </div>
  );
}

function GridImg({ src }: { src: string }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  return <>
    {state === 'loading' && <span className="skeleton" style={{ position: 'absolute', inset: 0, borderRadius: 0 }} aria-hidden />}
    {state !== 'error' && <img src={src} alt="" loading="lazy" decoding="async" onLoad={() => setState('ready')} onError={() => setState('error')} style={{ opacity: state === 'ready' ? 1 : 0 }} />}
  </>;
}
