import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ShieldAlert } from 'lucide-react';
import { privacy } from '../api/endpoints';
import { LEGAL } from '../components/ReportDialog';
import { ErrorNote, PageHead } from '../components/ui';
import { LEGAL_CONTACTS } from '../lib/legalOperator';
import { Turnstile, TURNSTILE_ENABLED } from '../components/Turnstile';
import { t } from '../i18n';

// PL-1 (public-launch correction, REVIEW ONLY): EU DSA Art. 16 notice mechanism for anyone, signed in or not.
// - Content is identified by its link (exact electronic location). V1 public links: posts (/p/<id>).
// - Name/email are optional, and not collected at all for child sexual abuse notices.
// - The reported person is never told who sent a notice. No account is created; nothing is stored in the browser.
// - Abuse control: dedicated per-IP limit on the server (app.js) plus the general API limit.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CSAM = 'child_exploitation';
const FALLBACK_CONTACT = LEGAL_CONTACTS.legal ?? 'the legal contact on the Terms page';

/** Accepts a full link to a post (any host, path /p/<id>) or the bare post id. Returns the id or null. */
export function postIdFromLink(input: string): string | null {
  const raw = input.trim();
  if (UUID.test(raw)) return raw.toLowerCase();
  try {
    const u = new URL(raw);
    const m = u.pathname.match(/^\/p\/([^/]+)\/?$/);
    return m && UUID.test(m[1]) ? m[1].toLowerCase() : null;
  } catch { return null; }
}

export function PublicIllegalNotice() {
  const [link, setLink] = useState('');
  const [category, setCategory] = useState('');
  const [explanation, setExplanation] = useState('');
  const [reference, setReference] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [goodFaith, setGoodFaith] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [removed, setRemoved] = useState(false);
  const [human, setHuman] = useState<string | null>(null); const [humanReset, setHumanReset] = useState(0); // T-1

  const postId = postIdFromLink(link);
  const csam = category === CSAM;
  const emailOk = csam || !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const ready = !!postId && !!category && explanation.trim().length >= 20 && goodFaith && emailOk && !busy && (!TURNSTILE_ENABLED || !!human);

  async function submit() {
    if (!ready || !postId) return;
    setBusy(true); setError(null);
    try {
      const r = await privacy.illegalReport({
        targetType: 'post', targetId: postId, illegalityCategory: category, explanation: explanation.trim(),
        ...(human ? { turnstileToken: human } : {}),
        ...(reference.trim() ? { legalReference: reference.trim() } : {}),
        // Never sent for child sexual abuse notices (the server also discards them for that category).
        ...(!csam && name.trim() ? { reporterName: name.trim() } : {}),
        ...(!csam && email.trim() ? { reporterEmail: email.trim() } : {}),
      });
      setRemoved(r.report?.targetState === 'removed');
      setReceipt(r.report?.id ?? 'received');
    } catch (e) { setError(e); setHumanReset(k => k + 1); } finally { setBusy(false); }
  }

  if (receipt) return (
    <div className="stack">
      <PageHead eyebrow={t("Trust & safety")} title={t("Notice received")} />
      <div className="card pad stack">
        <div className="note ok"><ShieldAlert size={18} />{t("Your notice was received and will be reviewed promptly. The decision is recorded with a statement of reasons.")}</div>
        {removed && <p className="small" style={{ margin: 0 }}>{t("The content you reported is already unavailable on Basubasa. Your notice is still recorded and reviewed.")}</p>}
        {receipt !== 'received' && <p className="small">Reference: <code>{receipt}</code>. Keep it if you contact us about this notice.</p>}
        <p className="small muted" style={{ margin: 0 }}>No confirmation email is sent. {email.trim() && !csam ? t("If we need to update you, we will use the email you gave.") : ''} Questions: {FALLBACK_CONTACT}.</p>
        <Link className="btn" to="/">{t("Back to Basubasa")}</Link>
      </div>
    </div>
  );

  return (
    <div className="stack">
      <PageHead eyebrow={t("Trust & safety")} title={t("Report illegal content")} lede={t("For anyone, with or without an account. Use this to tell us about content on Basubasa you believe is illegal.")} />
      <div className="card pad stack">
        <div className="field"><label htmlFor="pn-link">{t("Link to the post")}</label>
          <input id="pn-link" className="input" inputMode="url" placeholder="https://…/p/…" value={link} onChange={e => setLink(e.target.value)} aria-invalid={!!link && !postId} />
          {link && !postId && <div className="tiny muted">Paste the full link to a post (it contains /p/). For a comment, link the post and quote the comment below. For a profile or anything else, email {FALLBACK_CONTACT}.</div>}
        </div>
        <div className="field"><label htmlFor="pn-cat">{t("Type of illegal content")}</label>
          <select id="pn-cat" className="input" value={category} onChange={e => setCategory(e.target.value)}>
            <option value="" disabled>{t("Choose one")}</option>{LEGAL.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
        {csam && <div className="note warn">{t("If a child is in immediate danger, contact local emergency services first. Do not download, share or keep the content. You don't need to give your name or email for this kind of notice, and we don't ask for them.")}</div>}
        <div className="field"><label htmlFor="pn-why">{t("Why it is illegal (at least 20 characters)")}</label>
          <textarea id="pn-why" className="textarea" maxLength={4000} value={explanation} onChange={e => setExplanation(e.target.value)} /></div>
        <div className="field"><label htmlFor="pn-ref">{t("Law or legal reference (optional)")}</label>
          <input id="pn-ref" className="input" maxLength={500} value={reference} onChange={e => setReference(e.target.value)} /></div>
        {!csam && <>
          <div className="field"><label htmlFor="pn-name">{t("Your name (optional)")}</label>
            <input id="pn-name" className="input" maxLength={200} autoComplete="name" value={name} onChange={e => setName(e.target.value)} /></div>
          <div className="field"><label htmlFor="pn-email">{t("Your email (optional, so we can tell you the outcome)")}</label>
            <input id="pn-email" className="input" type="email" maxLength={320} autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} aria-invalid={!emailOk} /></div>
        </>}
        <label className="small"><input type="checkbox" checked={goodFaith} onChange={e => setGoodFaith(e.target.checked)} /> I believe in good faith that the information in this notice is accurate and complete.</label>
        <p className="tiny muted" style={{ margin: 0 }}>We don't tell the person reported who sent a notice. Your details are used only to handle this notice and are disclosed only where strictly necessary and lawful. See the <Link to="/privacy">{t("Privacy Policy")}</Link> and <Link to="/moderation">{t("how moderation works")}</Link>. For copyright, see the <Link to="/copyright">{t("Copyright Policy")}</Link>.</p>
        <Turnstile action="notice" onToken={setHuman} resetKey={humanReset} />
        <ErrorNote error={error} />
        <button className="btn primary block" disabled={!ready} onClick={submit}>{busy ? t("Sending…") : t("Send notice")}</button>
      </div>
    </div>
  );
}
