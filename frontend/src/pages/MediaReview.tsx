import { useEffect, useMemo, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, CheckCircle2, ExternalLink, Eye, EyeOff, Film, Flag, ImageIcon, ShieldCheck, ShieldOff, Siren, UserMinus, XCircle } from 'lucide-react';
import { ApiError } from '../api/client';
import { mediaReview, moderation, privacy, reports, type PendingMedia } from '../api/endpoints';
import { Dialog, Empty, ErrorNote, Spinner } from '../components/ui';
import { ago } from '../lib/time';

const REASON_LABEL: Record<string, string> = {
  auto_publish_disabled: 'Passed every check; automatic publication is off (shadow mode)',
  child_safety_signal: 'Child-safety signal (handled by the escalation process)',
  ai_flagged: 'AI safety scan flagged this media', dangerous_content_category: 'AI scan found a dangerous category',
  scan_error: 'Safety scan failed', scan_incomplete: 'Safety scan incomplete', video_frame_evidence_incomplete: 'Video frame evidence incomplete',
  csam_hash_check_missing: 'Specialised child-safety hash check not run', csam_hash_check_error: 'Child-safety hash check errored',
  hash_provider_not_allowed: 'Hash provider not allowed', hash_scan_content_mismatch: 'Hash check did not match the scanned file',
  cleanup_hold: 'Media is on hold', open_reports: 'Has open user reports', account_risk: 'Uploader account needs stricter review',
  account_restricted: 'Uploader is restricted or suspended', prior_media_removals: 'Uploader had media removed recently',
  active_copyright_strikes: 'Uploader has active copyright strikes', new_account: 'New account', email_unverified: 'Email not verified',
  minor_account: 'Uploader is a minor',
};
const DECISION_LABEL: Record<string, string> = { auto_publish: 'Auto-published', human_review: 'Needs human review', quarantine: 'Quarantined', child_safety_escalation: 'Child-safety escalation' };
const ILLEGAL_CATEGORIES = [['child_exploitation', 'Child sexual exploitation'], ['terrorism', 'Terrorism'], ['hate_speech', 'Illegal hate speech'], ['fraud', 'Fraud'],
  ['privacy_violation', 'Privacy violation'], ['intellectual_property', 'Intellectual property'], ['other_illegal', 'Other illegal content']] as const;
const riskChip = (r?: string | null) => (r === 'high' || r === 'critical' ? ' danger' : r === 'medium' || r === 'elevated' ? ' gold' : '');
type MediaAction = 'reject' | 'revoke' | 'restrict' | 'escalate';
type Target = { postId: string } | { reelId: string } | null;
const ACTION_TITLE: Record<MediaAction, string> = { reject: 'Reject media', revoke: 'Revoke published media', restrict: 'Restrict uploader', escalate: 'Escalate as illegal content' };

/** Media review (AI-first). The automated policy publishes low-risk media; flagged, uncertain or higher-risk media
 *  lands here privately. Previews are blurred until a deliberate reveal; quarantined media never previews; the server
 *  excludes child-safety items from this queue and its preview entirely. Every action is an existing moderator route. */
export function MediaQueue() {
  const [view, setView] = useState<'pending' | 'reported'>('pending');
  const q = useQuery({ queryKey: ['media-review', view], queryFn: view === 'pending' ? mediaReview.queue : mediaReview.reported, retry: false });
  if (q.isError && q.error instanceof ApiError && q.error.status === 403) return <Navigate to="/" replace />;
  // A server without the AI-first queue update ignores view=reported and returns the pending list; never show that
  // list under the "reported" label.
  const unsupported = view === 'reported' && !!q.data?.media.some(m => !('open_reports' in m));
  return (
    <div className="stack">
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={view === 'pending'} onClick={() => setView('pending')}>Awaiting review</button>
        <button role="tab" aria-selected={view === 'reported'} onClick={() => setView('reported')}>Reported after publication</button>
      </div>
      <div className="note small"><ShieldCheck size={16} />{view === 'pending'
        ? 'Media here is private. Approval also needs a completed safety scan; a photo the AI flagged only for violence or harassment can be approved with a written reason, other flags cannot. Suspected child sexual abuse material never appears here: it is quarantined and escalated.'
        : 'Published media with an open report. Revoking withdraws it from every delivery path immediately and overrides the automated decision.'}</div>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} onRetry={() => q.refetch()} /> : unsupported
        ? <div className="card"><Empty icon={<Flag size={30} />} title="Not available on this server" text="Re-review of reported published media needs the AI-first review-queue update, which is not deployed here." /></div>
        : !q.data.media.length
        ? <div className="card"><Empty icon={<CheckCircle2 size={30} />} title={view === 'pending' ? 'No media awaiting review' : 'No reported published media'} /></div>
        : <div className="feed">{q.data.media.map(m => <MediaCard key={m.id} m={m} reported={view === 'reported'} />)}</div>}
    </div>
  );
}

const OVERRIDE_CATEGORIES = ['violence', 'harassment'];

function MediaCard({ m, reported }: { m: PendingMedia; reported: boolean }) {
  const qc = useQueryClient();
  const [action, setAction] = useState<MediaAction | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [reason, setReason] = useState('');
  const approve = useMutation({
    mutationFn: () => mediaReview.decide(m.id, 'approve', flagged ? reason.trim() : undefined),
    onSuccess: () => { setMsg({ ok: true, text: 'Approved.' }); qc.invalidateQueries({ queryKey: ['media-review'] }); },
    onError: (e: unknown) => setMsg({ ok: false, text: e instanceof Error ? e.message : 'Approval failed' }),
  });
  const target: Target = m.post_id ? { postId: m.post_id } : m.reel_id ? { reelId: m.reel_id } : null;
  const all = m.auto_reasons ?? [];
  const reasons = all.length > 1 ? all.filter(r => r !== 'account_risk') : all;
  const cats = Array.isArray(m.scan_categories) ? m.scan_categories : [];
  // Mild-flag override (server: services/mediaFlagOverride.js). Only these AI flags can be released by a person, with a
  // written reason; anything else (sexual, graphic violence, self-harm, child safety, quarantine) cannot be approved.
  const flagged = m.scan_status === 'review' && cats.length > 0;
  const overridable = flagged && !m.quarantined && cats.every(c => OVERRIDE_CATEGORIES.includes(c));
  const noTarget = target ? undefined : 'Not attached to a post or reel';
  // Separate gates: a restricted/suspended/banned uploader's media stays reviewable here, but approval would not
  // override the account restriction, so the server refuses it; the button says why instead of failing silently.
  const uploaderBlocked = !!m.account_status && m.account_status !== 'active';
  return (
    <article className="card post">
      <div className="row between wrap" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 10, minWidth: 0 }}>
          <span className="avatar t4" style={{ width: 40, height: 40, borderRadius: 12 }}>{m.media_type === 'video' ? <Film size={18} /> : <ImageIcon size={18} />}</span>
          <div style={{ minWidth: 0 }}><b style={{ textTransform: 'capitalize' }}>{m.purpose} {m.media_type}</b>
            <div className="tiny muted">{m.mime_type} · {(Number(m.size_bytes) / 1024).toFixed(0)} KB · uploaded {ago(m.created_at)}</div></div>
        </div>
        <div className="row wrap" style={{ gap: 6 }}>
          {m.auto_decision && <span className={`chip${m.quarantined ? ' danger' : ''}`}>{m.quarantined ? <ShieldOff size={12} /> : <Bot size={12} />}{DECISION_LABEL[m.auto_decision] ?? m.auto_decision}</span>}
          {m.auto_severity && m.auto_severity !== 'none' && <span className={`chip${riskChip(m.auto_severity)}`}>Severity: {m.auto_severity}</span>}
          {uploaderBlocked && <span className="chip danger"><UserMinus size={12} />Uploader {m.account_status}</span>}
          {reported && <span className="chip gold"><Flag size={12} />{m.open_reports ?? 0} open report{m.open_reports === 1 ? '' : 's'}</span>}
        </div>
      </div>

      {reported ? (
        <div className="media-review-box">
          <div><p className="small muted" style={{ margin: 0 }}>This media is public. Review it where it is published.</p>
            {m.post_id ? <Link className="btn sm soft" style={{ marginTop: 8 }} to={`/p/${m.post_id}`}><ExternalLink size={14} />Open post</Link>
              : <p className="tiny muted" style={{ margin: '6px 0 0' }}>Attached to a reel.</p>}</div>
        </div>
      ) : m.quarantined ? (
        <div className="media-review-box quarantined" role="note">
          <ShieldOff size={22} />
          <div><b>Preview disabled</b><p className="small" style={{ margin: '4px 0 0' }}>Quarantined by the automated policy for a dangerous category. Decide from the scan details below; if it may be illegal, use Escalate.</p></div>
        </div>
      ) : <BlurredPreview m={m} />}

      <dl className="review-facts">
        <div><dt>Why it is here</dt><dd>{reported
          ? `${m.open_reports ?? 0} open user report${m.open_reports === 1 ? '' : 's'} · ${m.auto_decision === 'auto_publish' ? 'published by the automated policy' : 'published after moderator approval'}`
          : reasons.length ? reasons.map(r => REASON_LABEL[r] ?? r.replace(/_/g, ' ')).join(' · ')
          : m.auto_decision ? DECISION_LABEL[m.auto_decision] ?? m.auto_decision : 'No automated decision recorded yet'}</dd></div>
        <div><dt>Safety scan</dt><dd>{m.scan_status ?? 'not scanned'}{cats.length ? ` · ${cats.join(', ')}` : ''}{m.frames_scanned ? ` · ${m.frames_scanned} frames` : ''}{m.scanned_at ? ` · ${ago(m.scanned_at)}` : ''}</dd></div>
        <div><dt>Uploader</dt><dd>
          <span className={`chip${riskChip(m.account_risk)}`}>Risk: {m.account_risk ?? 'unknown'}</span>{' '}
          {m.account_status ?? 'unknown'}{m.account_created_at ? ` · joined ${ago(m.account_created_at)}` : ''}
          {m.active_strikes ? ` · ${m.active_strikes} copyright strike${m.active_strikes === 1 ? '' : 's'}` : ''}{m.account_is_minor ? ' · minor' : ''}
        </dd></div>
      </dl>

      <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
        {!reported && (!flagged || overridable) && <button className="btn sm" disabled={approve.isPending || uploaderBlocked}
          title={uploaderBlocked ? 'Approval is unavailable while the uploader is not in good standing' : undefined}
          onClick={() => (flagged ? setOverrideOpen(true) : approve.mutate())}><CheckCircle2 size={14} />{flagged ? 'Approve anyway…' : 'Approve'}</button>}
        {reported
          ? <button className="btn sm danger" onClick={() => setAction('revoke')}><XCircle size={14} />Revoke</button>
          : <button className="btn sm danger" onClick={() => setAction('reject')}><XCircle size={14} />Reject</button>}
        <button className="btn sm" disabled={!target} title={noTarget} onClick={() => setAction('restrict')}><UserMinus size={14} />Restrict uploader</button>
        <button className="btn sm danger" disabled={!target} title={noTarget} onClick={() => setAction('escalate')}><Siren size={14} />Escalate</button>
      </div>
      {uploaderBlocked && !reported && <div className="note small warn" style={{ marginTop: 8 }}><UserMinus size={16} />The uploader is {m.account_status}. This media stays private: you can reject or escalate it now. Approval stays unavailable until the account is in good standing, and even then public delivery requires account eligibility.</div>}
      {!reported && flagged && !overridable && <div className="note small warn" style={{ marginTop: 8 }}><ShieldOff size={16} />The AI flagged this for {cats.join(', ')}. This flag cannot be overridden: reject it if it breaks the rules.</div>}
      {!reported && overrideOpen && overridable && (
        <div className="note small warn stack" style={{ marginTop: 8, gap: 8 }}>
          <div><b>You are overriding the AI ({cats.join(', ')}).</b> Only approve if you have looked at the photo and it is harmless, for example cartoon or game fighting. Your reason is saved in the moderation log.</div>
          <textarea rows={2} maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} placeholder="Why is this safe to show? (at least 10 characters)" aria-label="Reason for overriding the AI flag" />
          <div className="row wrap" style={{ gap: 8 }}>
            <button className="btn sm" disabled={approve.isPending || reason.trim().length < 10} onClick={() => approve.mutate()}><CheckCircle2 size={14} />Approve with this reason</button>
            <button className="btn sm soft" onClick={() => { setOverrideOpen(false); setReason(''); }}>Cancel</button>
          </div>
        </div>)}
      {msg && <div className={`note small ${msg.ok ? 'ok' : 'warn'}`} style={{ marginTop: 8 }} role="status">{msg.text}</div>}
      {action && <MediaActionDialog m={m} action={action} target={target} reported={reported}
        onDone={t => { setMsg({ ok: true, text: t }); setAction(null); }} onClose={() => setAction(null)} />}
    </article>
  );
}

/** Blurred by default; the moderator must deliberately reveal. The file is fetched with the moderator's token
 *  (server sends no-store) and held only as an in-memory object URL, released when the card unmounts. */
function BlurredPreview({ m }: { m: PendingMedia }) {
  const [revealed, setRevealed] = useState(false);
  const p = useQuery({ queryKey: ['media-preview', m.id], queryFn: () => mediaReview.preview(m.id), retry: false, staleTime: Infinity, gcTime: 0 });
  const url = useMemo(() => (p.data ? URL.createObjectURL(p.data.blob) : null), [p.data]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const cats = Array.isArray(m.scan_categories) ? m.scan_categories : [];
  if (p.isPending) return <div className="media-review-box"><Spinner /></div>;
  if (p.isError || !url) return <div className="media-review-box"><ErrorNote error={p.error ?? new Error('Preview unavailable')} /></div>;
  return (
    <div className="media-review-preview">
      {m.media_type === 'video'
        ? <video src={url} className={revealed ? '' : 'blurred'} controls={revealed} muted playsInline preload="metadata" aria-label="Media under review" />
        : <img src={url} className={revealed ? '' : 'blurred'} alt="Media under review" draggable={false} />}
      {!revealed
        ? <div className="reveal-overlay">
            <EyeOff size={22} /><span className="small">Blurred until you choose to view it{cats.length ? ` · flagged: ${cats.join(', ')}` : ''}</span>
            <button className="btn sm" onClick={() => setRevealed(true)}><Eye size={14} />Reveal</button>
          </div>
        : <button className="btn sm hide-btn" onClick={() => setRevealed(false)}><EyeOff size={14} />Blur again</button>}
    </div>
  );
}

function MediaActionDialog({ m, action, target, reported, onDone, onClose }:
  { m: PendingMedia; action: MediaAction; target: Target; reported: boolean; onDone: (msg: string) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(''); const [category, setCategory] = useState<string>('other_illegal');
  const minLen = action === 'escalate' ? 20 : 1;
  const kind = target && 'postId' in target ? 'post' : 'reel';
  const r = useMutation({
    mutationFn: async () => {
      const n = note.trim();
      if (action === 'reject' || action === 'revoke') {
        await mediaReview.decide(m.id, action, n);
        return action === 'reject' ? 'Rejected. The media stays private.' : 'Revoked. Delivery withdrawn.';
      }
      if (!target) throw new Error('Not attached to a post or reel');
      if (action === 'restrict') {
        // Existing routes: account restrictions are taken against a report under review (the decision record),
        // so the moderator files one, claims it, then restricts.
        const rep = await reports.create(target, 'moderator_media_review', n.slice(0, 1000));
        await moderation.claim(rep.report.id);
        await moderation.restrict(rep.report.id, n);
        return 'Uploader restricted.';
      }
      await privacy.illegalReport({ targetType: kind, targetId: 'postId' in target ? target.postId : target.reelId, illegalityCategory: category, explanation: n });
      try { await mediaReview.decide(m.id, reported ? 'revoke' : 'reject', `Escalated (${category}): ${n}`.slice(0, 1000)); }
      catch (e) { throw new Error(`The illegal-content report was filed, but the media was not withdrawn: ${e instanceof Error ? e.message : 'error'}`); }
      return `Escalated and ${reported ? 'revoked' : 'rejected'}. The illegal-content report is in the legal queue.`;
    },
    onSuccess: t => { qc.invalidateQueries({ queryKey: ['media-review'] }); onDone(t); },
  });
  return (
    <Dialog title={ACTION_TITLE[action]} onClose={onClose}>
      <div className="stack">
        {action === 'escalate' && <>
          <div className="note small warn"><Siren size={16} />Files an illegal-content report for the attached {kind} and {reported ? 'revokes' : 'rejects'} the media. Do not copy or download the material.</div>
          <div className="field"><label htmlFor="cat">Category</label>
            <select id="cat" className="input" value={category} onChange={e => setCategory(e.target.value)}>{ILLEGAL_CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
        </>}
        {action === 'restrict' && <div className="note small"><UserMinus size={16} />Files a moderator report on the attached {kind} and restricts the uploader's account. The media decision is separate.</div>}
        <div className="field"><label htmlFor="mn">Reason (required{minLen > 1 ? `, at least ${minLen} characters` : ''})</label>
          <textarea id="mn" className="textarea" maxLength={action === 'escalate' ? 4000 : 1000} value={note} onChange={e => setNote(e.target.value)} />
          <span className="hint">Kept with the decision record.</span></div>
        <ErrorNote error={r.error} />
        <button className="btn danger" disabled={note.trim().length < minLen || r.isPending} onClick={() => r.mutate()}>{r.isPending ? 'Saving…' : ACTION_TITLE[action]}</button>
      </div>
    </Dialog>
  );
}
