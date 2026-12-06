import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { TERMS_VERSION } from '../lib/legalVersions';
import { MailCheck, Shield, User } from 'lucide-react';
import { Turnstile, TURNSTILE_ENABLED } from '../components/Turnstile';
import { auth } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { ErrorNote, Logo } from '../components/ui';
import { t } from '../i18n';
import { tr } from '../i18n/rich';
import { PasswordInput } from '../components/PasswordInput';

function AuthCard({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <div className="auth">
      <aside className="auth-art" aria-hidden>
        <Logo />
        <div><div className="eyebrow" style={{ color: '#ffd2b8' }}>{t("Your world, your way")}</div><h2 className="title" style={{ color: '#fff', marginTop: 8 }}>{t("Real people.")}<br />{t("Real stories.")}<span className="period">.</span></h2><p style={{ opacity: .9, maxWidth: 380 }}>{t("A brighter everyday — with a fresh anonymous identity whenever you need one.")}</p></div>
      </aside>
      <main className="auth-main">
        <div className="auth-card stack" style={{ gap: 18 }}>
          <Link to="/" className="mobile-brand" aria-label={t("Basubasa home")}><Logo /></Link>
          <div><h1 className="title" style={{ fontSize: 30 }}>{title}<span className="period">.</span></h1>{sub && <p className="lede" style={{ margin: '6px 0 0' }}>{sub}</p>}</div>
          {children}
          <nav className="legal-links tiny" aria-label={t("Policies")}><Link to="/terms">{t("Terms")}</Link><Link to="/privacy">{t("Privacy")}</Link><Link to="/community-guidelines">{t("Guidelines")}</Link><Link to="/cookies">{t("Cookies")}</Link><Link to="/safety">{t("Safety")}</Link></nav>
        </div>
      </main>
    </div>
  );
}

export const AUTH_NOTICE_KEY = 'basubasa:auth-notice';

export function Login() {
  const { login } = useAuth();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string } };
  // One-shot sign-out notice (e.g. after scheduling deletion), read once and cleared.
  const [notice] = useState(() => sessionStorage.getItem(AUTH_NOTICE_KEY));
  useEffect(() => { sessionStorage.removeItem(AUTH_NOTICE_KEY); }, []);
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await login(email, password); nav(loc.state?.from ?? '/', { replace: true }); }
    catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <AuthCard title={t("Welcome back")} sub={t("Log in to Basubasa")}>
      {notice && <div className="note ok" role="status">{notice}</div>}
      <form className="stack" onSubmit={submit}>
        <div className="field"><label htmlFor="le">{t("Email")}</label><input id="le" className="input" type="email" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} /></div>
        <div className="field">
          <div className="row between"><label htmlFor="lp">{t("Password")}</label><Link to="/forgot-password" className="tiny" style={{ color: 'var(--brand)' }}>{t("Forgot?")}</Link></div>
          <PasswordInput id="lp" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        <ErrorNote error={error} />
        <button className="btn primary block" disabled={busy}>{busy ? t("Logging in…") : t("Log in")}</button>
      </form>
      <p className="small muted" style={{ textAlign: 'center', margin: 0 }}>{t("New here?")} <Link to="/register" style={{ color: 'var(--brand)', fontWeight: 600 }}>{t("Create an account")}</Link></p>
      <p className="tiny muted" style={{ textAlign: 'center', margin: 0 }}>{t("Account deactivated or scheduled for deletion?")} <Link to="/recover" style={{ textDecoration: 'underline' }}>{t("Restore it")}</Link></p>
    </AuthCard>
  );
}

export function Register() {
  const [type, setType] = useState<'normal' | 'anonymous'>('normal');
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [username, setUsername] = useState(''); const [displayName, setDisplayName] = useState('');
  const [agree, setAgree] = useState(false);
  const [dob, setDob] = useState(''); // D33: the server decides eligibility (18+); no client-side age check is trusted
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(null); const [done, setDone] = useState(false);
  const [human, setHuman] = useState<string | null>(null); const [humanReset, setHumanReset] = useState(0); // T-1
  const pwBytes = new TextEncoder().encode(password).length;
  const usernameOk = type === 'anonymous' || /^[a-z0-9_]{3,30}$/i.test(username.trim());
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && pwBytes >= 8 && pwBytes <= 72 && usernameOk && agree && /^\d{4}-\d{2}-\d{2}$/.test(dob) && (!TURNSTILE_ENABLED || !!human);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await auth.register({ accountType: type, email: email.trim(), password, dateOfBirth: dob, acceptedTerms: true, termsVersion: TERMS_VERSION, ...(human ? { turnstileToken: human } : {}), ...(type === 'normal' ? { username: username.trim(), ...(displayName.trim() ? { displayName: displayName.trim() } : {}) } : {}) });
      setDone(true);
    } catch (err) { setError(err); setHumanReset(k => k + 1); } finally { setBusy(false); } // tokens are single-use
  }
  if (done) return (
    <AuthCard title={t("Check your inbox")} sub={`We sent a verification link to ${email.trim()}.`}>
      <div className="note ok"><MailCheck size={18} />{t("Open the link to verify your email, then log in.")}</div>
      <Link className="btn block" to="/login">{t("Go to log in")}</Link>
    </AuthCard>
  );
  return (
    <AuthCard title={t("Join Basubasa")} sub={t("Choose how you want to show up")}>
      <form className="stack" onSubmit={submit}>
        <div className="choice" role="group" aria-label={t("Account type")}>
          <button type="button" aria-pressed={type === 'normal'} onClick={() => setType('normal')}><User size={18} color="var(--primary)" /><b>{t("Personal")}</b><span className="tiny muted">{t("Public profile, username, followers")}</span></button>
          <button type="button" aria-pressed={type === 'anonymous'} onClick={() => setType('anonymous')}><Shield size={18} color="var(--primary)" /><b>{t("Anonymous")}</b><span className="tiny muted">{t("No profile. A new alias in every conversation")}</span></button>
        </div>
        {type === 'anonymous' && <div className="note small">{t("Anonymous accounts never show a username. Each post gets its own alias that can't be linked to your other posts. Our community rules still apply.")}</div>}
        <div className="field"><label htmlFor="re">{t("Email")}</label><input id="re" className="input" type="email" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} /><span className="hint">{t("Private. Used for verification and recovery only.")}</span></div>
        {type === 'normal' && <>
          <div className="field"><label htmlFor="ru">{t("Username")}</label><input id="ru" className="input" autoComplete="username" required value={username} onChange={e => setUsername(e.target.value)} aria-invalid={!!username && !usernameOk} /><span className="hint">{t("3–30 letters, numbers or underscores.")}</span></div>
          <div className="field"><label htmlFor="rd">{t("Display name (optional)")}</label><input id="rd" className="input" maxLength={100} value={displayName} onChange={e => setDisplayName(e.target.value)} /></div>
        </>}
        <div className="field"><label htmlFor="rp">{t("Password")}</label><PasswordInput id="rp" autoComplete="new-password" required value={password} onChange={e => setPassword(e.target.value)} /><span className="hint">{t("At least 8 characters.")}</span></div>
        <div className="field"><label htmlFor="rdob">{t("Date of birth")}</label><input id="rdob" className="input" type="date" autoComplete="bday" required value={dob} onChange={e => setDob(e.target.value)} /><span className="hint">{t("Private. Never shown on your profile; used only to confirm eligibility.")}</span></div>
        <label className="row small muted" style={{ alignItems: 'flex-start' }}><input type="checkbox" checked={agree} onChange={e => setAgree(e.target.checked)} style={{ marginTop: 3 }} /><span>{tr("I agree to the {terms} and {guidelines}, and I have read the {privacy}.", { terms: <Link to="/terms" target="_blank" style={{ color: 'var(--primary-ink)' }}>{t("Terms of Service")}</Link>, guidelines: <Link to="/community-guidelines" target="_blank" style={{ color: 'var(--primary-ink)' }}>{t("Community Guidelines")}</Link>, privacy: <Link to="/privacy" target="_blank" style={{ color: 'var(--primary-ink)' }}>{t("Privacy Policy")}</Link> })}</span></label>
        <p className="tiny muted" style={{ margin: 0 }}>{t("This is only about using Basubasa. Optional choices such as ads or analytics are asked for separately, and none are active today.")}</p>
        <Turnstile action="register" onToken={setHuman} resetKey={humanReset} />
        <ErrorNote error={error} />
        <button className="btn primary block" disabled={!valid || busy}>{busy ? t("Creating account…") : t("Create account")}</button>
      </form>
      <p className="small muted" style={{ textAlign: 'center', margin: 0 }}>{t("Already have an account?")} <Link to="/login" style={{ color: 'var(--brand)', fontWeight: 600 }}>{t("Log in")}</Link></p>
    </AuthCard>
  );
}

export function VerifyEmail() {
  const [params] = useSearchParams();
  // Read the one-time token once, then remove it from the address bar and history (it is single-use and hashed on the
  // server, but it should not linger in history, screenshots or shared screens).
  const [token] = useState(() => params.get('token'));
  const sent = useRef(false);
  const [state, setState] = useState<'working' | 'ok' | 'error'>('working'); const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (sent.current) return; sent.current = true;
    if (!token) { setState('error'); return; }
    auth.verifyEmail(token).then(() => setState('ok'), e => { setError(e); setState('error'); });
  }, [token]);
  return (
    <AuthCard title={state === 'ok' ? t("Email verified") : state === 'working' ? t("Verifying…") : t("Link not valid")}>
      {state === 'ok' && <Link className="btn primary block" to="/login">{t("Log in")}</Link>}
      {state === 'error' && <><ErrorNote error={error ?? new Error(t("Missing token"))} /><ResendVerification /></>}
    </AuthCard>
  );
}

function ResendVerification() {
  const [email, setEmail] = useState(''); const [sent, setSent] = useState(false);
  return sent ? <div className="note ok">{t("If that account exists and is unverified, a new link is on its way.")}</div> : (
    <form className="row" onSubmit={e => { e.preventDefault(); auth.resendVerification(email.trim()).finally(() => setSent(true)); }}>
      <input className="input" type="email" placeholder={t("Your email")} required value={email} onChange={e => setEmail(e.target.value)} />
      <button className="btn">{t("Resend")}</button>
    </form>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState(''); const [sent, setSent] = useState(false); const [error, setError] = useState<unknown>(null);
  return (
    <AuthCard title={t("Reset your password")} sub={t("We'll email you a reset link")}>
      {sent ? <div className="note ok">{t("If an account uses that email, a reset link is on its way. It expires soon, so use it quickly.")}</div> : (
        <form className="stack" onSubmit={async e => { e.preventDefault(); try { await auth.forgotPassword(email.trim()); setSent(true); } catch (err) { setError(err); } }}>
          <div className="field"><label htmlFor="fe">{t("Email")}</label><input id="fe" className="input" type="email" required value={email} onChange={e => setEmail(e.target.value)} /></div>
          <ErrorNote error={error} />
          <button className="btn primary block">{t("Send reset link")}</button>
        </form>
      )}
      <Link to="/login" className="small muted" style={{ textAlign: 'center' }}>{t("Back to log in")}</Link>
    </AuthCard>
  );
}

export function ResetPassword() {
  const [params] = useSearchParams(); const nav = useNavigate();
  const [token] = useState(() => params.get('token') ?? '');   // kept in memory; removed from the address bar below
  useEffect(() => { window.history.replaceState(window.history.state, '', window.location.pathname); }, []);
  const [pw, setPw] = useState(''); const [error, setError] = useState<unknown>(null); const [busy, setBusy] = useState(false);
  return (
    <AuthCard title={t("Choose a new password")} sub={t("All your sessions will be signed out")}>
      <form className="stack" onSubmit={async e => {
        e.preventDefault(); setBusy(true);
        try { await auth.resetPassword(token, pw); nav('/login', { replace: true }); } catch (err) { setError(err); } finally { setBusy(false); }
      }}>
        <div className="field"><label htmlFor="np">{t("New password")}</label><PasswordInput id="np" autoComplete="new-password" minLength={8} required value={pw} onChange={e => setPw(e.target.value)} /></div>
        <ErrorNote error={error} />
        <button className="btn primary block" disabled={busy || pw.length < 8}>{t("Set password")}</button>
      </form>
    </AuthCard>
  );
}

export function Recover() {
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<string | null>(null); const [error, setError] = useState<unknown>(null);
  async function run(kind: 'reactivate' | 'cancel') {
    setError(null); setMsg(null);
    try { await (kind === 'reactivate' ? auth.reactivate(email.trim(), password) : auth.cancelDeletion(email.trim(), password)); setMsg(kind === 'reactivate' ? t("Account reactivated. You can log in now.") : t("Deletion cancelled. You can log in now.")); }
    catch (e) { setError(e); }
  }
  return (
    <AuthCard title={t("Restore your account")} sub={t("Reactivate a deactivated account or cancel a scheduled deletion")}>
      <div className="field"><label htmlFor="ce">{t("Email")}</label><input id="ce" className="input" type="email" value={email} onChange={e => setEmail(e.target.value)} /></div>
      <div className="field"><label htmlFor="cp">{t("Password")}</label><PasswordInput id="cp" value={password} onChange={e => setPassword(e.target.value)} /></div>
      <ErrorNote error={error} />{msg && <div className="note ok">{msg}</div>}
      <div className="row"><button className="btn block" onClick={() => run('reactivate')}>{t("Reactivate")}</button><button className="btn block" onClick={() => run('cancel')}>{t("Cancel deletion")}</button></div>
      <Link to="/login" className="small muted" style={{ textAlign: 'center' }}>{t("Back to log in")}</Link>
    </AuthCard>
  );
}
