import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { privacy, reports } from '../api/endpoints';
import { Dialog, ErrorNote } from './ui';
import { AGE_CHALLENGE_ENABLED } from '../lib/config';
import { t } from '../i18n';
import { tr } from '../i18n/rich';

// Reason codes are free text on the API (<=40 chars); these stable codes keep moderation queues consistent.
const REASONS: [string, string][] = [
  ['spam', t("Spam or scam")],
  ['harassment', t("Harassment or bullying")],
  ['hate', t("Hate speech or symbols")],
  ['violence', t("Violence or threats")],
  ['sexual_content', t("Nudity or sexual content")],
  ['child_safety', t("Child safety concern")],
  ['self_harm', t("Suicide or self-harm")],
  ['misinformation', t("False or misleading information")],
  ['impersonation', t("Impersonation")],
  // B6/D34: routes to the age-challenge process (separate from content moderation). Hidden unless D34 is approved and
  // moderators can resolve it (AGE_CHALLENGE_ENABLED, default off).
  ...(AGE_CHALLENGE_ENABLED ? [['underage_account', 'Account may belong to someone under 18'] as [string, string]] : []),
  ['other', t("Something else")],
];

type Target = { postId?: string; commentId?: string; reelId?: string; reelCommentId?: string };
// Legal notice (existing POST /privacy/illegal-content-reports): separate from community-guideline reports.
export const LEGAL: [string, string][] = [
  ['child_exploitation', t("Child sexual exploitation")], ['terrorism', t("Terrorist content")], ['hate_speech', t("Illegal hate speech")],
  ['fraud', t("Fraud or scam")], ['counterfeit', t("Counterfeit goods")], ['privacy_violation', t("Privacy violation")],
  ['defamation', t("Defamation")], ['intellectual_property', t("Intellectual property")], ['other_illegal', t("Other illegal content")],
];
function legalTarget(t: Target): { targetType: 'post' | 'comment' | 'reel' | 'reel_comment'; targetId: string } | null {
  if (t.postId) return { targetType: 'post', targetId: t.postId };
  if (t.commentId) return { targetType: 'comment', targetId: t.commentId };
  if (t.reelId) return { targetType: 'reel', targetId: t.reelId };
  if (t.reelCommentId) return { targetType: 'reel_comment', targetId: t.reelCommentId };
  return null;
}

export function ReportDialog({ target, onClose }: { target: Target; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const [mode, setMode] = useState<'guidelines' | 'legal'>('guidelines');
  const [category, setCategory] = useState('');
  const [reference, setReference] = useState('');
  const lt = legalTarget(target);

  async function submit() {
    setBusy(true); setError(null);
    try {
      if (mode === 'legal' && lt) await privacy.illegalReport({ ...lt, illegalityCategory: category, explanation: details.trim(), ...(reference.trim() ? { legalReference: reference.trim() } : {}) });
      else await reports.create(target, reason, details.trim() || undefined);
      setDone(true);
    }
    catch (e) { setError(e); } finally { setBusy(false); }
  }

  return (
    <Dialog title={t("Report")} onClose={onClose}>
      {done ? (
        <div className="stack">
          <div className="note ok"><ShieldAlert size={18} />{mode === 'legal'
            ? t("Your legal notice was received. It is reviewed promptly; the decision is recorded with a statement of reasons.")
            : t("Thanks. Our moderators will review this report. You can follow it in Settings → My reports.")}</div>
          <button className="btn block" onClick={onClose}>{t("Done")}</button>
        </div>
      ) : (
        <div className="stack">
          {lt && <div className="segmented" role="tablist">
            <button role="tab" aria-pressed={mode === 'guidelines'} onClick={() => setMode('guidelines')}>{t("Breaks the rules")}</button>
            <button role="tab" aria-pressed={mode === 'legal'} onClick={() => setMode('legal')}>{t("Illegal content")}</button>
          </div>}
          <p className="muted small" style={{ margin: 0 }}>{mode === 'legal'
            ? t("A legal notice about content you believe is illegal. Explain why, so it can be assessed against the law.")
            : t("Reports are confidential. The person you report is not told who reported them.")}</p>
          {mode === 'legal' ? <>
            <div className="field"><label htmlFor="lc">{t("Type of illegal content")}</label>
              <select id="lc" className="input" value={category} onChange={e => setCategory(e.target.value)}>
                <option value="" disabled>{t("Choose one")}</option>{LEGAL.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
            {category === 'child_exploitation' && <div className="note warn">{t("If a child is in immediate danger, contact local emergency services first. Do not download, share or keep the content.")}</div>}
            <div className="field"><label htmlFor="le">{t("Why it is illegal (at least 20 characters)")}</label>
              <textarea id="le" className="textarea" maxLength={4000} value={details} onChange={e => setDetails(e.target.value)} /></div>
            <div className="field"><label htmlFor="lr">{t("Law or legal reference (optional)")}</label>
              <input id="lr" className="input" maxLength={500} value={reference} onChange={e => setReference(e.target.value)} /></div>
          </> : <>
          <div className="radio-list" role="radiogroup">
            {REASONS.map(([code, label]) => (
              <label key={code}><input type="radio" name="reason" value={code} checked={reason === code} onChange={() => setReason(code)} />{label}</label>
            ))}
          </div>
          {reason === 'child_safety' && (
            <div className="note warn">{t("If a child is in immediate danger, contact local emergency services first. Do not download, share or keep the content.")}</div>
          )}
          <div className="field">
            <label htmlFor="rd">{t("Details (optional)")}</label>
            <textarea id="rd" className="textarea" maxLength={2000} value={details} onChange={e => setDetails(e.target.value)} />
          </div>
          </>}
          <p className="tiny muted" style={{ margin: 0 }}>{tr("See the {guidelines} and {moderation}.", { guidelines: <Link to="/community-guidelines" target="_blank">{t("Community Guidelines")}</Link>, moderation: <Link to="/moderation" target="_blank">{t("how moderation and appeals work")}</Link> })}</p>
          <ErrorNote error={error} />
          <button className="btn primary block" disabled={busy || (mode === 'legal' ? !category || details.trim().length < 20 : !reason)} onClick={submit}>{busy ? t("Sending…") : mode === 'legal' ? t("Send legal notice") : t("Submit report")}</button>
        </div>
      )}
    </Dialog>
  );
}
