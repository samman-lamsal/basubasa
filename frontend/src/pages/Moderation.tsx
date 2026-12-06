import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Gavel, Hand, ImageIcon, Scale, ShieldAlert, Trash2, UserMinus, UserX, XCircle } from 'lucide-react';
import { ApiError } from '../api/client';
import { appeals, moderation, type ModReport, type QueuedAppeal } from '../api/endpoints';
import { MediaQueue } from './MediaReview';
import { AuthorName, Avatar, Dialog, Empty, ErrorNote, PageHead, Spinner } from '../components/ui';
import { ago } from '../lib/time';

const STATUSES = [['pending', 'Pending'], ['reviewing', 'In review'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed']] as const;
type Action = 'dismiss' | 'resolve' | 'remove' | 'suspend' | 'restrict';
const ACTION_LABEL: Record<Action, string> = { dismiss: 'Dismiss report', resolve: 'Resolve (no removal)', remove: 'Remove content', suspend: 'Suspend author', restrict: 'Restrict author' };

/** Moderator queue over the existing /api/moderation routes. The server enforces requireModerator on every call;
 *  a non-moderator gets 403 and is sent home. */
export function ModerationQueue() {
  const [area, setArea] = useState<'reports' | 'media' | 'appeals'>('reports');
  return (
    <div>
      <PageHead eyebrow="Trust & safety" title="Moderation" lede="Every decision is logged, and the reason you write is kept as the statement of reasons." />
      <div className="segmented" role="tablist" style={{ marginBottom: 16, maxWidth: 480 }}>
        <button role="tab" aria-pressed={area === 'reports'} onClick={() => setArea('reports')}><ShieldAlert size={15} />Reports</button>
        <button role="tab" aria-pressed={area === 'media'} onClick={() => setArea('media')}><ImageIcon size={15} />Media review</button>
        <button role="tab" aria-pressed={area === 'appeals'} onClick={() => setArea('appeals')}><Scale size={15} />Appeals</button>
      </div>
      {area === 'reports' ? <ReportsQueue /> : area === 'media' ? <MediaQueue /> : <AppealsQueue />}
    </div>
  );
}

function ReportsQueue() {
  const [status, setStatus] = useState<string>('pending');
  const q = useInfiniteQuery({
    queryKey: ['mod', status], initialPageParam: null as string | null, retry: false,
    queryFn: ({ pageParam }) => moderation.reports(status, pageParam),
    getNextPageParam: l => (l.pagination.hasMore ? l.pagination.nextCursor : null),
  });
  if (q.isError && q.error instanceof ApiError && q.error.status === 403) return <Navigate to="/" replace />;
  const items = q.data?.pages.flatMap(p => p.reports) ?? [];
  return (
    <div>
      <div className="tabs" role="tablist">
        {STATUSES.map(([v, l]) => <button key={v} role="tab" aria-selected={status === v} onClick={() => setStatus(v)}>{l}</button>)}
      </div>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} onRetry={() => q.refetch()} /> : !items.length
        ? <div className="card"><Empty icon={<CheckCircle2 size={30} />} title="Queue is clear" text="No reports with this status." /></div>
        : <div className="feed">{items.map(r => <ReportCard key={r.id} r={r} />)}</div>}
      {q.hasNextPage && <button className="btn block" style={{ marginTop: 12 }} onClick={() => q.fetchNextPage()}>Show more</button>}
    </div>
  );
}

function ReportCard({ r }: { r: ModReport }) {
  const qc = useQueryClient();
  const [action, setAction] = useState<Action | null>(null);
  const claim = useMutation({ mutationFn: () => moderation.claim(r.id), onSuccess: () => qc.invalidateQueries({ queryKey: ['mod'] }) });
  const t = r.target;
  const open = r.status === 'pending' || r.status === 'reviewing';
  return (
    <article className="card post">
      <div className="row between wrap" style={{ gap: 8 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <span className="chip brand"><ShieldAlert size={12} />{r.reason.replace(/_/g, ' ')}</span>
          <span className="chip">{t?.type.replace('_', ' ') ?? 'unknown'}</span>
          <span className="tiny muted">reported {ago(r.createdAt)}</span>
        </div>
        <span className={`chip${r.status === 'pending' ? ' gold' : ''}`}>{r.status}</span>
      </div>
      {r.details && <p className="small strong-muted" style={{ margin: '10px 0 0' }}>“{r.details}”</p>}
      <div style={{ marginTop: 12, padding: 14, borderRadius: 14, background: 'var(--surface-alt)' }}>
        {t ? <>
          <div className="post-head"><Avatar author={t.author ?? null} size={32} /><div className="who"><AuthorName author={t.author ?? null} /><div className="sub">Author account: {t.authorAccountStatus ?? 'unknown'}{t.deleted ? ' · content removed' : ''}</div></div></div>
          {t.content ? <p className="post-body" style={{ marginBottom: 0 }}>{t.content}</p> : <p className="small muted" style={{ margin: '8px 0 0' }}>No text content.</p>}
        </> : <p className="small muted" style={{ margin: 0 }}>Target no longer available.</p>}
      </div>
      {r.resolutionNote && <p className="small muted" style={{ margin: '10px 0 0' }}><b>{r.actionTaken ?? 'Decision'}:</b> {r.resolutionNote}{r.reviewer?.username ? ` — @${r.reviewer.username}` : ''}</p>}
      {open && (
        <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
          {r.status === 'pending' && <button className="btn sm soft" disabled={claim.isPending} onClick={() => claim.mutate()}><Hand size={14} />Claim</button>}
          <button className="btn sm" onClick={() => setAction('dismiss')}><XCircle size={14} />Dismiss</button>
          <button className="btn sm" onClick={() => setAction('resolve')}><Gavel size={14} />Resolve</button>
          {t && !t.deleted && <button className="btn sm danger" onClick={() => setAction('remove')}><Trash2 size={14} />Remove content</button>}
          {t && <button className="btn sm" onClick={() => setAction('restrict')}><UserMinus size={14} />Restrict author</button>}
          {t && <button className="btn sm danger" onClick={() => setAction('suspend')}><UserX size={14} />Suspend author</button>}
        </div>
      )}
      <div style={{ marginTop: claim.error ? 10 : 0 }}><ErrorNote error={claim.error} /></div>
      {action && <ActionDialog r={r} action={action} onClose={() => setAction(null)} />}
    </article>
  );
}

function ActionDialog({ r, action, onClose }: { r: ModReport; action: Action; onClose: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(''); const [hours, setHours] = useState(24);
  const m = useMutation({
    mutationFn: () => action === 'dismiss' ? moderation.dismiss(r.id, note.trim()) : action === 'resolve' ? moderation.resolve(r.id, note.trim())
      : action === 'remove' ? moderation.removeContent(r.id, note.trim()) : action === 'restrict' ? moderation.restrict(r.id, note.trim())
      : moderation.suspend(r.id, hours, note.trim()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['mod'] }); onClose(); },
  });
  return (
    <Dialog title={ACTION_LABEL[action]} onClose={onClose}>
      <div className="stack">
        {action === 'suspend' && <div className="field"><label htmlFor="hrs">Suspension length in hours (1–720)</label><input id="hrs" className="input" type="number" min={1} max={720} value={hours} onChange={e => setHours(Math.max(1, Math.min(720, Number(e.target.value) || 1)))} /></div>}
        <div className="field"><label htmlFor="note">Reason (required)</label><textarea id="note" className="textarea" maxLength={2000} value={note} onChange={e => setNote(e.target.value)} /><span className="hint">Kept with the decision record.</span></div>
        <ErrorNote error={m.error} />
        <button className={`btn ${action === 'remove' || action === 'suspend' ? 'danger' : 'primary'}`} disabled={!note.trim() || m.isPending} onClick={() => m.mutate()}>{m.isPending ? 'Saving…' : ACTION_LABEL[action]}</button>
      </div>
    </Dialog>
  );
}

/** Appeals of moderation decisions (/api/appeals). A person decides; the note is shown to the user as the reason.
 *  The appellant's identity is not shown. Reversing does not undo the original action automatically: undo it first. */
function AppealsQueue() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['appeals-queue'], queryFn: appeals.queue, retry: false });
  const [open, setOpen] = useState<{ appeal: QueuedAppeal; outcome: 'upheld' | 'rejected' } | null>(null);
  const [note, setNote] = useState('');
  const m = useMutation({
    mutationFn: () => appeals.decide(open!.appeal.id, open!.outcome, note.trim()),
    onSuccess: () => { setOpen(null); setNote(''); qc.invalidateQueries({ queryKey: ['appeals-queue'] }); },
  });
  if (q.isError && q.error instanceof ApiError && q.error.status === 403) return <Navigate to="/" replace />;
  if (q.isPending) return <Spinner />;
  if (q.isError) return <ErrorNote error={q.error} />;
  if (q.data.unavailable) return <div className="card pad small muted">Appeals are not installed on this server yet.</div>;
  if (!q.data.appeals.length) return <Empty icon={<Scale size={28} />} title="No appeals waiting" text="When someone asks for a review of a decision, it appears here." />;
  return (
    <div className="stack">
      <p className="small muted" style={{ margin: 0 }}>Aim to answer within 14 days. Where possible, someone other than the original moderator should decide.
        <b> If you reverse a decision, undo the original action first</b> (for example restore the account or the content); this screen records the outcome and tells the user.</p>
      {q.data.appeals.map(ap => (
        <div key={ap.id} className="card pad stack" style={{ gap: 8 }}>
          <div className="row between wrap"><b>Appeal of: <span style={{ textTransform: 'capitalize' }}>{ap.decisionType.replace(/_/g, ' ')}</span></b><span className="tiny muted">asked {ago(ap.createdAt)}</span></div>
          {ap.explanation && <p className="small" style={{ margin: 0 }}><b>Original reason:</b> {ap.explanation}</p>}
          <div className="row wrap tiny muted" style={{ gap: 8 }}>
            {ap.contentType && <span className="chip">{ap.contentType}{ap.contentId ? ` ${ap.contentId.slice(0, 8)}` : ''}</span>}
            {ap.legalBasis && <span>Basis: {ap.legalBasis}</span>}
            {ap.automatedDetection && <span className="chip">Automated detection</span>}
            {ap.decidedAt && <span>decided {ago(ap.decidedAt)}</span>}
          </div>
          <p className="small" style={{ margin: 0, whiteSpace: 'pre-wrap' }}><b>User says:</b> {ap.reason}</p>
          {ap.youDecided && <p className="tiny" style={{ margin: 0, color: 'var(--warn, #b45309)' }}>You made the original decision. If another moderator is available, let them decide.</p>}
          {ap.yourOwn ? <p className="tiny muted" style={{ margin: 0 }}>This is your own appeal: another moderator must decide it.</p> : (
            <div className="row wrap" style={{ gap: 8 }}>
              <button className="btn sm" onClick={() => { setNote(''); setOpen({ appeal: ap, outcome: 'upheld' }); }}><CheckCircle2 size={14} />User is right: reverse</button>
              <button className="btn sm" onClick={() => { setNote(''); setOpen({ appeal: ap, outcome: 'rejected' }); }}><XCircle size={14} />Keep the decision</button>
            </div>
          )}
        </div>
      ))}
      {open && (
        <Dialog title={open.outcome === 'upheld' ? 'Reverse the decision' : 'Keep the decision'} onClose={() => setOpen(null)}>
          <div className="stack" style={{ gap: 10 }}>
            {open.outcome === 'upheld' && <p className="small" style={{ margin: 0 }}>Have you already undone the original action? The user will be told the decision was reversed.</p>}
            <div className="field"><label htmlFor="appeal-note">Reason shown to the user</label>
              <textarea id="appeal-note" className="textarea" rows={4} maxLength={2000} value={note} onChange={e => setNote(e.target.value)} />
              <span className="hint">{note.trim().length < 20 ? `At least 20 characters (${note.trim().length}/20)` : `${note.trim().length}/2000`}</span></div>
            {m.isError && <ErrorNote error={m.error} />}
            <button className="btn primary" disabled={note.trim().length < 20 || m.isPending} onClick={() => m.mutate()}>Record outcome</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
