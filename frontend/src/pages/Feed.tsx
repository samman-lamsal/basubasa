import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark, CornerDownRight, Flag, MessageCircle, Plus, Users } from 'lucide-react';
import { ApiError } from '../api/client';
import { comments as commentsApi, posts, saved } from '../api/endpoints';
import type { Comment, FeedPage, Post } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { ComposerSheet } from '../components/Composer';
import { PostCard } from '../components/PostCard';
import { AdSlot } from '../components/AdSlot';
import { WelcomeCard } from '../components/WelcomeCard';
import { Fragment } from 'react';
import { ReportDialog } from '../components/ReportDialog';
import { AuthorName, Avatar, Empty, ErrorNote, PageHead, Spinner } from '../components/ui';
import { ago } from '../lib/time';
import { uuidv7 } from '../lib/uuidv7';
import { t } from '../i18n';

export function PostList({ queryKey, fetchPage, empty }: { queryKey: unknown[]; fetchPage: (cursor: string | null) => Promise<FeedPage>; empty: ReactNode }) {
  const q = useInfiniteQuery({
    queryKey, initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    getNextPageParam: last => (last.pagination?.hasMore ? last.pagination.nextCursor : null),
  });
  if (q.isPending) return <SkeletonFeed />;
  if (q.isError) return <ErrorNote error={q.error} onRetry={() => q.refetch()} />;
  const items: Post[] = q.data.pages.flatMap(p => p.posts);
  if (!items.length) return <div className="card">{empty}</div>;
  return (
    <div className="feed">
      {items.map((p, i) => <Fragment key={p.id}><PostCard post={p} />{(i + 1) % 8 === 0 && <AdSlot besideAnonymous={p.author?.type === 'anonymous'} />}</Fragment>)}
      {q.hasNextPage && <button className="btn block" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>{q.isFetchingNextPage ? t("Loading…") : t("Show more")}</button>}
    </div>
  );
}

function SkeletonFeed() {
  return <div className="feed" aria-busy="true">{[0, 1].map(i => (
    <div className="card post" key={i}><div className="row"><div className="skeleton" style={{ width: 42, height: 42, borderRadius: '50%' }} />
      <div className="stack" style={{ gap: 7, flex: 1 }}><div className="skeleton" style={{ height: 12, width: '35%' }} /><div className="skeleton" style={{ height: 10, width: '22%' }} /></div></div>
      <div className="stack" style={{ gap: 8, marginTop: 16 }}><div className="skeleton" style={{ height: 12 }} /><div className="skeleton" style={{ height: 12, width: '70%' }} /></div></div>
  ))}</div>;
}

export function Home() {
  const { account } = useAuth();
  const [tab, setTab] = useState<'recommended' | 'recent' | 'following'>('recommended');
  const [composing, setComposing] = useState(false);
  const first = account?.profile?.displayName?.split(' ')[0];
  return (
    <div>
      <PageHead eyebrow={t("Your corner of the internet")} title={first ? t("Good to see you, {name}", { name: first }) : t("Good to see you")} accent="✳" lede={t("Real people. Real stories. A brighter everyday.")} />
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'recommended'} onClick={() => setTab('recommended')}>{t("For you")}</button>
        <button role="tab" aria-selected={tab === 'recent'} onClick={() => setTab('recent')}>{t("Latest")}</button>
        {account && <button role="tab" aria-selected={tab === 'following'} onClick={() => setTab('following')}>{t("Following")}</button>}
        <span className="aside">{tab === 'recommended' ? t("Made for discovery") : tab === 'recent' ? t("Newest first") : t("People you follow")}</span>
      </div>
      <div className="feed">
        {account && <WelcomeCard account={account} onWrite={() => setComposing(true)} />}
        {account ? (
          <div className="card prompt">
            {account.accountType === 'anonymous' ? <Avatar author={{ type: 'anonymous', alias: '' }} size={38} /> : <Avatar name={account.profile?.displayName || account.profile?.username} url={account.profile?.avatarUrl} size={38} />}
            <button className="fake-input" onClick={() => setComposing(true)}>{t("Have something to share?")}</button>
            <button className="plus" aria-label={t("Create a post")} onClick={() => setComposing(true)}><Plus size={20} /></button>
          </div>
        ) : (
          <div className="card pad row between wrap">
            <div><b className="h2">{t("Join the conversation")}</b><div className="small muted">{t("Post, react and follow people you care about.")}</div></div>
            <div className="row"><Link className="btn primary" to="/register">{t("Sign up")}</Link><Link className="btn" to="/login">{t("Log in")}</Link></div>
          </div>
        )}
        {tab === 'following'
          ? <PostList key="f" queryKey={['feed', 'following']} fetchPage={c => posts.following(c)} empty={<Empty icon={<Users size={30} />} title={t("Nothing here yet")} text={t("Follow people to see their posts here.")}><Link className="btn soft" to="/explore">{t("Find people")}</Link></Empty>} />
          : <PostList key={tab} queryKey={['feed', tab]} fetchPage={c => posts.feed(tab, c)} empty={<Empty title={t("It's quiet here")} text={t("Be the first to share something.")} />} />}
      </div>
      {composing && <ComposerSheet onClose={() => setComposing(false)} />}
    </div>
  );
}

export function PostDetail() {
  const { postId = '' } = useParams();
  const { account } = useAuth();
  const q = useQuery({ queryKey: ['post', postId], queryFn: () => posts.one(postId) });
  return (
    <div className="feed">
      {q.isPending ? <Spinner /> : q.isError ? (
        q.error instanceof ApiError && q.error.status === 404
          ? <div className="card"><Empty title={t("Post not available")} text={t("It may have expired, been removed, or be visible only to followers.")} /></div>
          : <ErrorNote error={q.error} onRetry={() => q.refetch()} />
      ) : <PostCard post={q.data.post} full />}
      {q.isSuccess && <Comments postId={postId} canWrite={!!account} />}
    </div>
  );
}

function Comments({ postId, canWrite }: { postId: string; canWrite: boolean }) {
  const { account } = useAuth();
  const qc = useQueryClient();
  const list = useInfiniteQuery({
    queryKey: ['comments', postId], initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => commentsApi.list(postId, pageParam),
    getNextPageParam: l => (l.pagination.hasMore ? l.pagination.nextCursor : null),
  });
  const [text, setText] = useState(''); const [replyTo, setReplyTo] = useState<Comment | null>(null);
  const [key, setKey] = useState(uuidv7()); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(null);
  const [reporting, setReporting] = useState<string | null>(null);
  const mode = account?.accountType === 'anonymous' ? 'anonymous' : 'normal';
  async function send() {
    setBusy(true); setError(null);
    try { await commentsApi.create(postId, text.trim(), key, mode, replyTo?.id); setText(''); setReplyTo(null); setKey(uuidv7()); qc.invalidateQueries({ queryKey: ['comments', postId] }); qc.invalidateQueries({ queryKey: ['post', postId] }); }
    catch (e) { if (e instanceof ApiError && e.status === 409) setKey(uuidv7()); setError(e); } finally { setBusy(false); }
  }
  const all = list.data?.pages.flatMap(p => p.comments) ?? [];
  const roots = all.filter(c => !c.parentCommentId), kids = (id: string) => all.filter(c => c.parentCommentId === id);
  const item = (c: Comment, depth = 0) => (
    <div key={c.id} style={{ paddingLeft: depth ? 46 : 0 }}>
      <div className="row" style={{ alignItems: 'flex-start', padding: '12px 0' }}>
        <Avatar author={c.author} size={34} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="post-head" style={{ gap: 6 }}><AuthorName author={c.author} /><span className="tiny muted">· {ago(c.createdAt)}</span></div>
          <div className="post-body" style={{ margin: '3px 0 2px', fontSize: 14.5 }}>{c.content}</div>
          {canWrite && <div className="row" style={{ gap: 2 }}>
            {!depth && <button className="act" style={{ height: 28, fontSize: 12 }} onClick={() => setReplyTo(c)}><CornerDownRight size={13} />{t("Reply")}</button>}
            <button className="act" style={{ height: 28, fontSize: 12 }} onClick={() => setReporting(c.id)}><Flag size={13} />{t("Report")}</button>
          </div>}
        </div>
      </div>
      {kids(c.id).map(k => item(k, 1))}
    </div>
  );
  return (
    <section className="card pad" aria-label={t("Comments")}>
      <div className="row" style={{ gap: 8, marginBottom: 10 }}><MessageCircle size={18} color="var(--primary)" /><b className="h2">{t("Comments")}</b></div>
      {canWrite && (
        <div className="stack" style={{ gap: 8, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
          {replyTo && <span className="chip brand">Replying to {replyTo.author?.type === 'normal' ? '@' + replyTo.author.username : replyTo.author?.type === 'anonymous' ? replyTo.author.alias : 'comment'}<button className="icon-btn" style={{ width: 20, height: 20 }} aria-label={t("Cancel reply")} onClick={() => setReplyTo(null)}>×</button></span>}
          <textarea className="textarea" style={{ minHeight: 70 }} placeholder={mode === 'anonymous' ? t("Comment anonymously — kindly.") : t("Add a kind comment…")} maxLength={3000} value={text} onChange={e => setText(e.target.value)} aria-label={t("Comment")} />
          <div className="row between"><span className="tiny muted">{mode === 'anonymous' ? t("Shown under this conversation’s alias") : `${text.length}/3000`}</span><button className="btn primary sm" disabled={!text.trim() || busy} onClick={send}>{busy ? t("Sending…") : 'Comment'}</button></div>
          <ErrorNote error={error} />
        </div>
      )}
      {list.isPending ? <Spinner /> : list.isError ? <ErrorNote error={list.error} /> : roots.length === 0 ? <p className="muted small" style={{ margin: '12px 0 0' }}>{t("No comments yet. Start the conversation.")}</p> : <div>{roots.map(c => item(c))}</div>}
      {list.hasNextPage && <button className="btn sm" onClick={() => list.fetchNextPage()}>{t("More comments")}</button>}
      {reporting && <ReportDialog target={{ commentId: reporting }} onClose={() => setReporting(null)} />}
    </section>
  );
}

export function Saved() {
  return (
    <div>
      <PageHead eyebrow={t("Kept for later")} title={t("Saved")} lede={t("Only you can see this list.")} />
      <PostList queryKey={['saved']} fetchPage={c => saved.list(c)} empty={<Empty icon={<Bookmark size={30} />} title={t("No saved posts")} text={t("Tap the bookmark on any post to keep it here.")} />} />
    </div>
  );
}
