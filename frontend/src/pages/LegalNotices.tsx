import { useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BellOff, CheckCircle2, Copy, Eye, Gavel, Hand, Scale, ShieldAlert, Trash2, XCircle } from 'lucide-react';
import { ApiError } from '../api/client';
import { legalNotices, type LegalNoticeAction, type LegalNoticeRow } from '../api/endpoints';
import { LEGAL } from '../components/ReportDialog';
import { Dialog, Empty, ErrorNote, PageHead, Spinner } from '../components/ui';
import { ago } from '../lib/time';

// B-1 (REVIEW ONLY): legal-notice operator dashboard over the existing admin legal-report API.
// Server-side admin only (requireAuth + requireAdmin on every call); anyone else gets 403 and is sent home.
// Lists show no notice text, no notifier identity and no reported content. The notice text appears only in the
// detail dialog; reported content is never previewed here.
const CATEGORY = Object.fromEntries(LEGAL) as Record<string, string>;
const TABS = [['pending', 'Pending'], ['all', 'All'], ['actioned', 'Actioned'], ['dismissed', 'Dismissed'], ['escalated_authority', 'Escalated'], ['urgent_escalated', 'Child-safety incident']] as const;
const ACTION_LABEL: Record<LegalNoticeAction, string> = { review: 'Take for review', action: 'Remove content', dismiss: 'Dismiss notice', escalate: 'Escalate to an authority' };
const PENDING = (s: string) => s === 'received' || s === 'reviewing';
const fmt = (iso: string) => new Date(iso).toLocaleString();

export function LegalNotices() {
  const [tab, setTab] = useState<string>('pending');
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['legal-notices', tab], queryFn: () => legalNotices.list(tab), retry: false, refetchInterval: 60_000 });
  if (q.isError && q.error instanceof ApiError && (q.error.status === 403 || q.error.status === 401)) return <Navigate to="/" replace />;
  const s = q.data?.summary;
  return (
    <div>
      <PageHead eyebrow="Trust & safety · admin" title="Legal notices" lede="Notices of illegal content. Urgent categories first. Every decision is recorded in the notice history." />
      {s && s.urgentPending > 0 && <div className="note error" role="alert" style={{ marginBottom: 12 }}><AlertTriangle size={18} />{s.urgentPending} urgent notice{s.urgentPending === 1 ? '' : 's'} waiting for review.</div>}
      {s && s.failedAlerts > 0 && <div className="note warn" role="alert" style={{ marginBottom: 12 }}><BellOff size={18} />{s.failedAlerts} operator alert{s.failedAlerts === 1 ? '' : 's'} could not be delivered. Open the notice to retry, and check the alert worker.</div>}
      {s && <p className="small muted" style={{ margin: '0 0 12px' }}>{s.pending} pending in total.</p>}
      <div className="tabs" role="tablist" style={{ overflowX: 'auto' }}>
        {TABS.map(([v, l]) => <button key={v} role="tab" aria-selected={tab === v} onClick={() => setTab(v)}>{l}</button>)}
      </div>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} onRetry={() => q.refetch()} /> : !q.data.reports.length
        ? <div className="card"><Empty icon={<CheckCircle2 size={30} />} title="Nothing here" text="No legal notices with this status." /></div>
        : <div className="feed">{q.data.reports.map(r => <NoticeRow key={r.id} r={r} onOpen={() => setOpen(r.id)} />)}</div>}
      {open && <NoticeDialog id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function NoticeRow({ r, onOpen }: { r: LegalNoticeRow; onOpen: () => void }) {
  return (
    <article className="card post" aria-label={`Legal notice ${r.id}`}>
      <div className="row between wrap" style={{ gap: 8 }}>
        <div className="row wrap" style={{ gap: 6 }}>
          {r.urgent && <span className="chip danger"><ShieldAlert size={12} />Urgent</span>}
          <span className="chip brand"><Scale size={12} />{CATEGORY[r.category] ?? r.category}</span>
          <span className="chip">{r.targetType.replace('_', ' ')}{r.targetState === 'removed' ? ' · already removed' : ''}</span>
        </div>
        <span className={`chip${PENDING(r.status) ? ' gold' : ''}`}>{r.status.replace('_', ' ')}</span>
      </div>
      <div className="small" style={{ marginTop: 10, display: 'grid', gap: 4 }}>
        <div><span className="muted">Reference </span><code style={{ wordBreak: 'break-all' }}>{r.id}</code></div>
        <div><span className="muted">Received </span>{fmt(r.createdAt)} <span className="muted">({ago(r.createdAt)})</span></div>
        <div><span className="muted">Reviewer </span>{r.assignee ? `@${r.assignee.username ?? 'admin'}` : 'not assigned'}</div>
        {r.alert && <div><span className="muted">Operator alert </span><span className={r.alert.state === 'failed' ? 'chip danger' : 'chip'}>{r.alert.state}{r.alert.state === 'failed' && r.alert.lastError ? ` · ${r.alert.lastError}` : ''}</span></div>}
        {r.childSafety && <div><span className="muted">Child-safety incident </span><span className="chip danger">{r.childSafety.status}</span></div>}
      </div>
      <button className="btn sm soft" style={{ marginTop: 12 }} onClick={onOpen}>Open notice</button>
    </article>
  );
}

function NoticeDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['legal-notice', id], queryFn: () => legalNotices.detail(id), retry: false });
  const [action, setAction] = useState<LegalNoticeAction | null>(null);
  const [escalating, setEscalating] = useState(false);
  const reveal = useMutation({ mutationFn: () => legalNotices.protectedTarget(id), onSuccess: () => qc.invalidateQueries({ queryKey: ['legal-notice', id] }) });
  const take = useMutation({ mutationFn: () => legalNotices.decide(id, 'review'), onSuccess: () => { qc.invalidateQueries({ queryKey: ['legal-notices'] }); qc.invalidateQueries({ queryKey: ['legal-notice', id] }); } });
  const retry = useMutation({ mutationFn: (alertId: string | number) => legalNotices.retryAlert(alertId), onSuccess: () => { qc.invalidateQueries({ queryKey: ['legal-notices'] }); qc.invalidateQueries({ queryKey: ['legal-notice', id] }); } });
  const n = q.data?.report;
  const open = n ? PENDING(n.status) : false;
  return (
    <Dialog title="Legal notice" onClose={onClose}>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : n && (
        <div className="stack">
          <div className="row wrap" style={{ gap: 6 }}>
            {n.urgent && <span className="chip danger"><ShieldAlert size={12} />Urgent</span>}
            <span className="chip brand">{CATEGORY[n.category] ?? n.category}</span>
            <span className="chip">{n.status.replace('_', ' ')}</span>
          </div>
          <div className="small"><span className="muted">Reference </span><code style={{ wordBreak: 'break-all' }}>{n.id}</code>
            <button className="btn sm ghost" aria-label="Copy reference" onClick={() => navigator.clipboard?.writeText(n.id)}><Copy size={13} /></button></div>
          <div className="small"><span className="muted">Received </span>{fmt(n.createdAt)}</div>
          <div className="small"><span className="muted">Target </span>{n.targetType.replace('_', ' ')} <code style={{ wordBreak: 'break-all' }}>{n.targetId}</code>{n.targetState === 'removed' ? ' · already removed when reported' : ''}</div>
          {n.category === 'child_exploitation'
            ? <div className="note error small"><ShieldAlert size={16} />Suspected child sexual exploitation. Do not copy, forward or screenshot. Reported content is not previewed here.</div>
            : <div className="note warn small">Reported content is not previewed here. Open it only if needed to assess the notice.</div>}
          <div className="field"><label>Notifier's explanation</label><div className="small" style={{ whiteSpace: 'pre-wrap', padding: 12, borderRadius: 12, background: 'var(--surface-alt)' }}>{n.explanation}</div></div>
          {n.legalReference && <div className="small"><span className="muted">Legal reference </span>{n.legalReference}</div>}
          <div className="small"><span className="muted">Notifier </span>{n.notifierSignedIn ? 'signed-in member (identity not shown)' : 'not signed in'}{n.notifierContact?.email ? ` · contact: ${n.notifierContact.name ? n.notifierContact.name + ' ' : ''}<${n.notifierContact.email}>` : ' · no contact given'}</div>
          {n.decisionNote && <div className="small"><span className="muted">Decision </span>{n.decisionNote}{n.escalatedTo ? ` (escalated to ${n.escalatedTo})` : ''}</div>}

          {open && (
            <div className="row wrap" style={{ gap: 8 }}>
              {n.status === 'received' && <button className="btn sm soft" disabled={take.isPending} onClick={() => take.mutate()}><Hand size={14} />Take for review</button>}
              {n.category === 'child_exploitation' ? <>
                <button className="btn sm" disabled={reveal.isPending} onClick={() => reveal.mutate()}><Eye size={14} />Reveal reported text (recorded)</button>
                <button className="btn sm danger" onClick={() => setEscalating(true)}><ShieldAlert size={14} />Open child-safety incident</button>
              </> : <>
                <button className="btn sm danger" onClick={() => setAction('action')}><Trash2 size={14} />Remove content</button>
                <button className="btn sm" onClick={() => setAction('escalate')}><Gavel size={14} />Escalate to authority</button>
              </>}
              <button className="btn sm" onClick={() => setAction('dismiss')}><XCircle size={14} />Dismiss</button>
            </div>
          )}
          <ErrorNote error={take.error ?? retry.error ?? reveal.error} />
          {reveal.data && <div className="note error small" style={{ display: 'block' }}>
            <b>Reported text (protected view, recorded in history; text only, no media is ever shown)</b>
            {!reveal.data.target.found ? <p style={{ margin: '6px 0 0' }}>The reported content no longer exists.</p> : <>
              <p style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{reveal.data.target.text || '(no text)'}</p>
              {reveal.data.target.mediaAttached && <p style={{ margin: '6px 0 0' }}>A media attachment exists and is not displayed. It needs the media child-safety workflow.</p>}
              {reveal.data.target.removed && <p style={{ margin: '6px 0 0' }}>Already removed from public view.</p>}
            </>}
          </div>}

          {q.data.alerts.length > 0 && <div className="stack" style={{ gap: 6 }}>
            <b className="small">Operator alerts</b>
            {q.data.alerts.map(a => (
              <div key={String(a.id)} className="row between wrap small" style={{ gap: 6 }}>
                <span>{a.kind.replace('_', ' ')} · <span className={a.state === 'failed' ? 'chip danger' : 'chip'}>{a.state}</span> · attempts {a.attempts}{a.lastError ? ` · ${a.lastError}` : ''}</span>
                {a.state === 'failed' && <button className="btn sm" disabled={retry.isPending} onClick={() => retry.mutate(a.id)}>Retry alert</button>}
              </div>))}
          </div>}

          <div className="stack" style={{ gap: 6 }}>
            <b className="small">History</b>
            {q.data.history.length === 0 ? <p className="small muted" style={{ margin: 0 }}>No decisions yet.</p>
              : <ol className="small" style={{ margin: 0, paddingLeft: 18 }}>{q.data.history.map((h, i) => (
                <li key={i}>{fmt(h.createdAt)} · <b>{h.event.replace(/_/g, ' ')}</b>{h.fromStatus || h.toStatus ? ` · ${h.fromStatus ?? '—'} → ${h.toStatus ?? '—'}` : ''}{h.actor?.username ? ` · @${h.actor.username}` : ''}</li>))}</ol>}
          </div>
          {action && <DecisionDialog id={n.id} action={action} onClose={() => setAction(null)} />}
          {escalating && <ChildSafetyDialog id={n.id} onClose={() => setEscalating(false)} />}
        </div>
      )}
    </Dialog>
  );
}

// B-2: protected child-safety escalation. Requires a written assessment and an explicit confirmation. On failure the
// server rolls everything back and the notice stays pending.
function ChildSafetyDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(''); const [ok, setOk] = useState(false);
  const m = useMutation({
    mutationFn: () => legalNotices.childSafetyEscalate(id, note.trim()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['legal-notices'] }); qc.invalidateQueries({ queryKey: ['legal-notice', id] }); },
  });
  return (
    <Dialog title="Open child-safety incident" onClose={onClose}>
      {m.data ? <div className="stack">
        <div className="note ok">Incident opened. Content quarantined: {m.data.quarantined ? 'yes' : 'already removed'}. Account restricted: {m.data.accountRestricted ? 'yes' : 'no change (not active)'}.</div>
        <p className="small muted" style={{ margin: 0 }}>Next: report to the competent authority through the child-safety process, as required by law.</p>
        <button className="btn" onClick={onClose}>Close</button>
      </div> : <div className="stack">
        <div className="note error small">This quarantines the reported content, opens a protected child-safety incident with an evidence hold, and restricts the account under the child-safety process. Use it only after you have assessed the content yourself.</div>
        <div className="field"><label htmlFor="cs-note">Assessment (at least 20 characters; no copies of the content)</label>
          <textarea id="cs-note" className="textarea" maxLength={4000} value={note} onChange={e => setNote(e.target.value)} /></div>
        <label className="small"><input type="checkbox" checked={ok} onChange={e => setOk(e.target.checked)} /> I have assessed this report and it is sufficiently substantiated.</label>
        <ErrorNote error={m.error} />
        <button className="btn danger" disabled={note.trim().length < 20 || !ok || m.isPending} onClick={() => m.mutate()}>{m.isPending ? 'Escalating…' : 'Open child-safety incident'}</button>
      </div>}
    </Dialog>
  );
}

function DecisionDialog({ id, action, onClose }: { id: string; action: LegalNoticeAction; onClose: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(''); const [to, setTo] = useState('');
  const m = useMutation({
    mutationFn: () => legalNotices.decide(id, action, note.trim(), action === 'escalate' ? to.trim() : undefined),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['legal-notices'] }); qc.invalidateQueries({ queryKey: ['legal-notice', id] }); onClose(); },
  });
  const ready = note.trim().length >= 20 && (action !== 'escalate' || to.trim().length > 0);
  return (
    <Dialog title={ACTION_LABEL[action]} onClose={onClose}>
      <div className="stack">
        {action === 'escalate' && <div className="field"><label htmlFor="ln-to">Authority (name and reference)</label><input id="ln-to" className="input" maxLength={200} value={to} onChange={e => setTo(e.target.value)} /></div>}
        <div className="field"><label htmlFor="ln-note">Decision note (at least 20 characters; kept as the statement of reasons)</label>
          <textarea id="ln-note" className="textarea" maxLength={4000} value={note} onChange={e => setNote(e.target.value)} /></div>
        <ErrorNote error={m.error} />
        <button className={`btn ${action === 'action' ? 'danger' : 'primary'}`} disabled={!ready || m.isPending} onClick={() => m.mutate()}>{m.isPending ? 'Saving…' : ACTION_LABEL[action]}</button>
      </div>
    </Dialog>
  );
}
