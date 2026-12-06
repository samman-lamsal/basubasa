import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarCheck, ShieldCheck } from 'lucide-react';
import { settings } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { ErrorNote } from '../components/ui';
import { t } from '../i18n';
import { tr } from '../i18n/rich';

/** D33 (V1 = 18+ worldwide). Shown in place of the app for signed-in accounts whose age is not yet confirmed.
 *  The server enforces the rule (403 AGE_CONFIRMATION_REQUIRED on account actions); this screen only collects the date.
 *  The date of birth is private: never shown on the profile and used only for age eligibility, legal compliance and safety. */
export function AgeGate() {
  const { refresh, forceSignedOut } = useAuth();
  const [dob, setDob] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(null);
  const [closed, setClosed] = useState(false);

  async function submit() {
    setBusy(true); setError(null);
    try {
      const r = await settings.setAge(dob);
      if ((r as { accountClosed?: boolean } | undefined)?.accountClosed) { setClosed(true); return; }
      await refresh();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }

  if (closed) return (
    <div className="card pad stack" role="status">
      <b className="h2">{t("This account has been closed")}</b>
      <p className="small muted" style={{ margin: 0 }}>{t("Basubasa is for people aged 18 or older. Your account has been scheduled for deletion and you have been signed out. Some records may be kept where the law or safety requires; see")} <Link to="/data-rights">{t("Your data & deletion")}</Link>.</p>
      <button className="btn block" onClick={() => forceSignedOut()}>{t("OK")}</button>
    </div>
  );

  return (
    <div className="card pad stack" style={{ gap: 14 }}>
      <div className="row" style={{ gap: 10 }}><CalendarCheck size={22} color="var(--primary)" /><b className="h2">{t("Confirm your date of birth")}</b></div>
      <p className="small muted" style={{ margin: 0 }}>{t("We need your date of birth before you can keep using Basubasa. It is private, never shown on your profile, and used only to check eligibility and keep the service safe.")}</p>
      <div className="field"><label htmlFor="agdob">{t("Date of birth")}</label>
        <input id="agdob" className="input" type="date" autoComplete="bday" value={dob} onChange={e => setDob(e.target.value)} /></div>
      <div className="note small"><ShieldCheck size={16} />{t("Please enter your real date of birth. Once confirmed, it can only be corrected by request.")}</div>
      <ErrorNote error={error} />
      <button className="btn primary block" disabled={!dob || busy} onClick={submit}>{busy ? t("Checking…") : t("Continue")}</button>
      <p className="tiny muted" style={{ margin: 0 }}>{tr("See the {terms} and {privacy}.", { terms: <Link to="/terms">{t("Terms")}</Link>, privacy: <Link to="/privacy">{t("Privacy Policy")}</Link> })} <button className="linklike" onClick={() => forceSignedOut()}>{t("Sign out")}</button></p>
    </div>
  );
}
