import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, Download, FileText, Flag, Gavel, Globe, KeyRound, Lock, LogOut, MonitorSmartphone, Scale, ShieldCheck, Trash2, UserCog, UserX, Users } from 'lucide-react';
import { ApiError } from '../api/client';
import { appeals, auth, privacy, profiles, reports, settings, type Decision, type MyAppeal } from '../api/endpoints';
import { apiBlob } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { Avatar, Dialog, ErrorNote, PageHead, Spinner, useTheme } from '../components/ui';
import { ago } from '../lib/time';
import { useCapabilities } from '../lib/capabilities';
import { LEGAL_CONTACTS } from '../lib/legalOperator';
import { ADS_ENABLED, MEDIA_UPLOADS_ENABLED } from '../lib/config';
import { AUTH_NOTICE_KEY } from './Auth';
import { CropDialog, useProfilePhotoPicker } from '../components/ProfilePhotoEditor';
import { LogoutConfirm } from '../components/LogoutConfirm';
import { LANGS, lang, setLang, t } from '../i18n';
import { tr } from '../i18n/rich';
import { PasswordInput } from '../components/PasswordInput';

// E6 (owner, 2026-11-08): no automated data-rights/deletion email exists yet. Confirm in the app; never claim an email was sent.
const PRIVACY_FOLLOW_UP = LEGAL_CONTACTS.privacy ?? 'the privacy contact on the Privacy Policy page';

const Row = ({ to, icon, title, sub }: { to: string; icon: ReactNode; title: string; sub?: string }) => (
  <Link className="settings-link" to={to}>{icon}<div style={{ flex: 1 }}><div style={{ fontWeight: 600 }}>{title}</div>{sub && <div className="small muted">{sub}</div>}</div><ChevronRight size={18} className="muted" /></Link>
);
const Page = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="stack"><PageHead eyebrow={t("Settings")} title={title}><Link to="/settings" className="btn sm ghost">{t("← All settings")}</Link></PageHead>{children}</div>
);

export function SettingsHome() {
  const { account } = useAuth();
  const [askLogout, setAskLogout] = useState(false);
  const normal = account?.accountType === 'normal';
  const caps = useCapabilities();
  return (
    <div className="stack">
      <PageHead eyebrow={t("Your space, your rules")} title={t("Settings")} lede={t("Make Basubasa feel like yours.")} />
      <div className="card pad row"><div style={{ flex: 1 }}><div style={{ fontWeight: 700 }}>{account?.email}</div><div className="small muted">{normal ? `${t("Personal account")}${account?.profile?.username ? ' · @' + account.profile.username : ''}` : t("Anonymous account")}</div></div></div>
      <Appearance />
      <div className="card list">
        <Row to="/settings/language" icon={<Globe size={20} />} title={t("Language")} sub={LANGS.find(l => l.code === lang())?.label} />
      </div>
      <div className="card list">
        {normal && <Row to="/settings/profile" icon={<UserCog size={20} />} title={t("Edit profile")} sub={t("Display name and bio")} />}
        <Row to="/settings/privacy" icon={<Lock size={20} />} title={t("Privacy")} sub={t("Private account, follow requests")} />
        <Row to="/settings/age" icon={<ShieldCheck size={20} />} title={t("Age")} sub={t("Date of birth for age-appropriate safety settings")} />
        <Row to="/follow-requests" icon={<Users size={20} />} title={t("Follow requests")} />
      </div>
      {/* Moderators only (server enforces requireModerator); reachable on phones where the sidebar is hidden. */}
      {caps.moderator && <div className="card list"><Row to="/admin/moderation" icon={<Gavel size={20} />} title={t("Moderation")} /></div>}
      <div className="card list">
        <Row to="/settings/password" icon={<KeyRound size={20} />} title={t("Password")} />
        <Row to="/settings/sessions" icon={<MonitorSmartphone size={20} />} title={t("Where you're logged in")} />
        <Row to="/settings/reports" icon={<Flag size={20} />} title={t("My reports")} sub={t("Track what you've reported")} />
        <Row to="/settings/decisions" icon={<Scale size={20} />} title={t("Decisions about my content")} sub={t("Moderation decisions, reasons and how to ask for a review")} />
      </div>
      <div className="card list">
        <Row to="/settings/data" icon={<Download size={20} />} title={t("Your data & rights")} sub={t("Access, export, correction, erasure (GDPR)")} />
        <Row to="/legal" icon={<Scale size={20} />} title={t("Terms, privacy & community guidelines")} />
        <Row to="/settings/deactivate" icon={<UserX size={20} />} title={t("Deactivate or delete account")} />
      </div>
      <button className="btn block" onClick={() => setAskLogout(true)}><LogOut size={16} />{t("Log out")}</button>
      {askLogout && <LogoutConfirm onClose={() => setAskLogout(false)} />}
    </div>
  );
}

/** Profile picture: uploaded, then checked automatically (AI scan + child-safety hash check; SQL 99 publishes it when all clear,
 *  otherwise a person reviews it). Until then other people see initials. Normal accounts only: anonymous never get one. */
function ProfilePhoto({ name, url, pendingId }: { name: string | null | undefined; url: string | null; pendingId: string | null }) {
  const qc = useQueryClient();
  const { refresh } = useAuth();
  const pick = useProfilePhotoPicker();
  const remove = useMutation({
    mutationFn: () => profiles.updateMe({ avatarMediaId: null }),
    onSuccess: async () => { qc.invalidateQueries({ queryKey: ['profile'] }); try { await refresh(); } catch { /* reloads later */ } pick.setNote(t("Profile photo removed.")); },
  });
  return (
    <div className="field">
      <label>{t("Profile photo")}</label>
      {pick.picker}
      <div className="row wrap" style={{ gap: 12, alignItems: 'center' }}>
        <button onClick={pick.open} aria-label={t("Choose profile picture")} style={{ padding: 0, border: 0, background: 'none', cursor: 'pointer', borderRadius: '50%' }}><Avatar name={name} url={url} size={64} /></button>
        <button className="btn sm" onClick={pick.open}>{url || pendingId ? t("Change photo") : t("Add photo")}</button>
        {(url || pendingId) && <button className="btn sm ghost" disabled={remove.isPending} onClick={() => remove.mutate()}>{t("Remove")}</button>}
      </div>
      {pendingId && !pick.note && <span className="hint">{t("Your new photo is being checked. Others see your initials until then.")}</span>}
      <span className="hint">{t("Every photo is checked automatically before others can see it; if anything is flagged, a person reviews it. Don't use a photo of someone else, or of a child.")}</span>
      {pick.note && <div className="note small">{pick.note}</div>}
      <ErrorNote error={remove.error} />
      {pick.file && <CropDialog file={pick.file} onClose={pick.close} onDone={pick.setNote} />}
    </div>
  );
}

export function EditProfile() {
  const { account } = useAuth();
  const username = account?.profile?.username ?? null;
  const qc = useQueryClient();
  const prof = useQuery({ queryKey: ['profile', username], queryFn: () => profiles.get(username!), enabled: !!username });
  const [displayName, setDisplayName] = useState<string | null>(null); const [bio, setBio] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => profiles.updateMe({ ...(displayName !== null ? { displayName } : {}), ...(bio !== null ? { bio } : {}) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['profile'] }),
  });
  const p = prof.data?.profile;
  return (
    <Page title={t("Edit profile")}>
      {!username && <div className="note">{t("Open your profile once so we can load it here.")}</div>}
      {prof.isPending && username ? <Spinner /> : (
        <div className="card pad stack">
          <div className="field"><label htmlFor="dn">{t("Display name")}</label><input id="dn" className="input" maxLength={80} value={displayName ?? p?.displayName ?? ''} onChange={e => setDisplayName(e.target.value)} /></div>
          <div className="field"><label htmlFor="bio">{t("Bio")}</label><textarea id="bio" className="textarea" maxLength={300} value={bio ?? p?.bio ?? ''} onChange={e => setBio(e.target.value)} /><span className="hint">{(bio ?? p?.bio ?? '').length}/300</span></div>
          {account?.accountType === 'normal' && (MEDIA_UPLOADS_ENABLED
            ? <ProfilePhoto name={p?.displayName || username} url={p?.avatarUrl ?? null} pendingId={p?.avatarUrl ? null : p?.avatarMediaId ?? null} />
            : <div className="note small">{t("Profile photos are not available yet.")}</div>)}
          <ErrorNote error={save.error} />{save.isSuccess && <div className="note ok">{t("Saved.")}</div>}
          <button className="btn primary" disabled={save.isPending || (displayName === null && bio === null)} onClick={() => save.mutate()}>{t("Save")}</button>
        </div>
      )}
    </Page>
  );
}

export function PrivacySettings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['privacy'], queryFn: settings.privacy });
  const set = useMutation({ mutationFn: (v: boolean) => settings.setPrivate(v), onSuccess: () => qc.invalidateQueries({ queryKey: ['privacy'] }) });
  return (
    <Page title={t("Privacy")}>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : (
        <div className="card pad stack">
          <div className="row between">
            <div><div style={{ fontWeight: 600 }}>{t("Private account")}</div><div className="small muted">{t("Only approved followers see your posts and lists.")}</div></div>
            <button className="toggle" role="switch" aria-checked={q.data.isPrivate} aria-label={t("Private account")} disabled={!q.data.privateModeAvailable || set.isPending} onClick={() => set.mutate(!q.data.isPrivate)} />
          </div>
          {!q.data.privateModeAvailable && <div className="note warn small">{t("Private accounts aren't switched on for this deployment yet.")}</div>}
          <ErrorNote error={set.error} />
          <div className="divider" />
          <div className="small muted">{t("Blocking someone hides your content from them and theirs from you, in both directions. Block from their profile.")}</div>
        </div>
      )}
      {ADS_ENABLED && <AdConsentCard />}
    </Page>
  );
}

// ADS (shown only when ads are switched on for the deployment, VITE_ADS_ENABLED). Owner decision 2026-11-15: everyone sees
// NON-personalised ads; this switch (consent 'third_party_sharing', off by default) turns on PERSONALISED ads. Withdrawing
// takes effect at once. Each change is recorded server-side with its version and time (basubasa_consent_records).
const ADS_CONSENT_VERSION = 'ads-2026-11-15';
function AdConsentCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['consents'], queryFn: privacy.consents });
  const latest = (q.data as { consents?: { purpose: string; action: string }[] } | undefined)?.consents?.find(c => c.purpose === 'third_party_sharing');
  const on = latest?.action === 'granted';
  const set = useMutation({ mutationFn: (v: boolean) => privacy.setConsent('third_party_sharing', v ? 'granted' : 'withdrawn', ADS_CONSENT_VERSION),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['consents'] }) });
  return (
    <div className="card pad stack">
      <div className="row between">
        <div><div style={{ fontWeight: 600 }}>{t("Personalised ads from Google")}</div><div className="small muted">{t("Basubasa shows ads from Google AdSense. With this off, ads are not based on your activity (non-personalised). Turn it on to let Google use cookies to personalise ads. Off unless you turn it on. Ads never appear next to anonymous posts.")}</div></div>
        <button className="toggle" role="switch" aria-checked={on} aria-label={t("Personalised ads from Google")} disabled={q.isPending || set.isPending} onClick={() => set.mutate(!on)} />
      </div>
      <ErrorNote error={q.error || set.error} />
      <div className="small muted">You can change this at any time. See our <Link to="/cookies">{t("Cookie and Consent Policy")}</Link>.</div>
    </div>
  );
}

export function AgeSettings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['age'], queryFn: settings.age });
  const [dob, setDob] = useState('');
  const set = useMutation({ mutationFn: () => settings.setAge(dob), onSuccess: () => qc.invalidateQueries({ queryKey: ['age'] }) });
  return (
    <Page title={t("Age")}>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : (
        <div className="card pad stack">
          {q.data.hasDeclaredDob ? <div className="note">{t("Date of birth on file. Basubasa is for people aged 18 or older; to correct it, contact us through the privacy contact in the Privacy Policy.")}</div> : <>
            <p className="small muted" style={{ margin: 0 }}>{t("We use your date of birth only to confirm you are 18 or older, for legal compliance and safety. It's private and never shown on your profile.")}</p>
            <div className="field"><label htmlFor="dob">{t("Date of birth")}</label><input id="dob" className="input" type="date" max={new Date().toISOString().slice(0, 10)} value={dob} onChange={e => setDob(e.target.value)} /></div>
            <ErrorNote error={set.error} />
            <button className="btn primary" disabled={!dob || set.isPending} onClick={() => set.mutate()}>{t("Save")}</button>
          </>}
        </div>
      )}
    </Page>
  );
}

export function PasswordSettings() {
  const { forceSignedOut } = useAuth(); const nav = useNavigate();
  const [cur, setCur] = useState(''); const [next, setNext] = useState('');
  const m = useMutation({ mutationFn: () => auth.changePassword(cur, next), onSuccess: () => { forceSignedOut(); nav('/login', { replace: true }); } });
  return (
    <Page title={t("Password")}>
      <div className="card pad stack">
        <div className="field"><label htmlFor="cpw">{t("Current password")}</label><PasswordInput id="cpw" autoComplete="current-password" value={cur} onChange={e => setCur(e.target.value)} /></div>
        <div className="field"><label htmlFor="npw">{t("New password")}</label><PasswordInput id="npw" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} /><span className="hint">{t("At least 8 characters. You'll be signed out everywhere.")}</span></div>
        <ErrorNote error={m.error} />
        <button className="btn primary" disabled={!cur || next.length < 8 || m.isPending} onClick={() => m.mutate()}>{t("Change password")}</button>
      </div>
    </Page>
  );
}

export function SessionSettings() {
  const qc = useQueryClient(); const { forceSignedOut } = useAuth(); const nav = useNavigate();
  const q = useQuery({ queryKey: ['sessions'], queryFn: settings.sessions });
  const revoke = useMutation({ mutationFn: settings.revokeSession, onSuccess: () => qc.invalidateQueries({ queryKey: ['sessions'] }) });
  const all = useMutation({ mutationFn: auth.logoutAll, onSuccess: () => { forceSignedOut(); nav('/login'); } });
  return (
    <Page title={t("Sessions")}>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : (
        <div className="card">{q.data.sessions.map(s => (
          <div className="list-item" key={s.id}><MonitorSmartphone size={20} className="muted" />
            <div style={{ flex: 1 }}><div className="small" style={{ fontWeight: 600 }}>Signed in {ago(s.createdAt)}</div><div className="tiny muted">Expires {new Date(s.expiresAt).toLocaleDateString()}</div></div>
            <button className="btn sm" onClick={() => revoke.mutate(s.id)}>{t("Sign out")}</button></div>
        ))}</div>
      )}
      <ErrorNote error={revoke.error ?? all.error} />
      <button className="btn danger" onClick={() => confirm(t("Sign out of every device, including this one?")) && all.mutate()}>{t("Sign out everywhere")}</button>
    </Page>
  );
}

export function MyReports() {
  const q = useQuery({ queryKey: ['my-reports'], queryFn: reports.mine });
  return (
    <Page title={t("My reports")}>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !q.data.reports.length ? <div className="card pad muted">{t("You haven't reported anything.")}</div> : (
        <div className="card">{q.data.reports.map(r => (
          <div className="list-item" key={r.id}><FileText size={18} className="muted" /><div style={{ flex: 1 }}><div className="small" style={{ fontWeight: 600, textTransform: 'capitalize' }}>{(r.reason ?? 'report').replace(/_/g, ' ')}</div><div className="tiny muted">{ago(r.createdAt)}</div></div><span className="chip">{r.status}</span></div>
        ))}</div>
      )}
    </Page>
  );
}

const RIGHTS: [string, string][] = [['access', t("Get a copy of my data")], ['portability', t("Export my data to take elsewhere")], ['rectification', t("Correct inaccurate data")], ['erasure', t("Erase my data")], ['restriction', t("Restrict processing")], ['objection', t("Object to processing")]];

export function DataRights() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['dsr'], queryFn: privacy.requests });
  const [type, setType] = useState('access'); const [scope, setScope] = useState('');
  const m = useMutation({ mutationFn: () => privacy.createRequest(type, scope.trim() || undefined), onSuccess: () => { setScope(''); qc.invalidateQueries({ queryKey: ['dsr'] }); } });
  return (
    <Page title={t("Your data & rights")}>
      <div className="card pad stack">
        <p className="small muted" style={{ margin: 0 }}>{t("Make a request under data-protection law. We respond within the legal deadline shown on each request.")}</p>
        <div className="radio-list">{RIGHTS.map(([v, l]) => <label key={v}><input type="radio" name="dsr" checked={type === v} onChange={() => setType(v)} />{l}</label>)}</div>
        <div className="field"><label htmlFor="sc">{t("Details (optional)")}</label><textarea id="sc" className="textarea" style={{ minHeight: 64 }} maxLength={1000} value={scope} onChange={e => setScope(e.target.value)} /></div>
        <ErrorNote error={m.error} />{m.isSuccess && <div className="note ok">Request received. It is listed below with its status and legal due date. No confirmation email is sent; for follow-up, contact {PRIVACY_FOLLOW_UP}.</div>}
        <button className="btn primary" disabled={m.isPending} onClick={() => m.mutate()}>{t("Submit request")}</button>
      </div>
      <div className="h2">{t("Your requests")}</div>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !q.data.requests.length ? <p className="muted small">{t("No requests yet.")}</p> : (
        <div className="card">{q.data.requests.map(r => (
          <div className="list-item" key={r.id}><div style={{ flex: 1 }}><div className="small" style={{ fontWeight: 600, textTransform: 'capitalize' }}>{r.requestType}</div><div className="tiny muted">Submitted {ago(r.createdAt)}{r.deadlineAt ? ` · due ${new Date(r.deadlineAt).toLocaleDateString()}` : ''}</div></div>{r.status === 'completed' && ['access', 'portability'].includes(r.requestType) ? <ExportButton id={r.id} /> : <span className="chip">{r.status}</span>}</div>
        ))}</div>
      )}
    </Page>
  );
}

export function Deactivate() {
  const { forceSignedOut } = useAuth(); const nav = useNavigate();
  const [pw, setPw] = useState(''); const [mode, setMode] = useState<'deactivate' | 'delete'>('deactivate'); const [confirmText, setConfirmText] = useState('');
  const m = useMutation({
    mutationFn: () => (mode === 'delete' ? auth.requestDeletion(pw) : auth.deactivate(pw)),
    onSuccess: () => {
      // One-shot notice for the login page (the auth guard's redirect would drop router state). No personal data.
      sessionStorage.setItem(AUTH_NOTICE_KEY, mode === 'delete'
        ? `Your account is scheduled for deletion in 30 days and you have been signed out. To cancel, use Restore your account (/recover) within 30 days. No confirmation email is sent; for questions, contact ${PRIVACY_FOLLOW_UP}.`
        : t("Your account is deactivated and you have been signed out. Log back in any time to restore it."));
      forceSignedOut();
      nav('/login', { replace: true });
    },
  });
  const blocked = mode === 'delete' && confirmText !== 'DELETE';
  return (
    <Page title={t("Deactivate or delete")}>
      <div className="card pad stack">
        <div className="radio-list">
          <label><input type="radio" checked={mode === 'deactivate'} onChange={() => setMode('deactivate')} /><div><b>{t("Deactivate")}</b><div className="small muted">{t("Hide your account. Log back in any time to restore it.")}</div></div></label>
          <label><input type="radio" checked={mode === 'delete'} onChange={() => setMode('delete')} /><div><b>{t("Delete permanently")}</b><div className="small muted">{t("Scheduled for deletion after a 30-day grace period. You can cancel within 30 days.")}</div></div></label>
        </div>
        {mode === 'delete' && <div className="field"><label htmlFor="cd">{t("Type DELETE to confirm")}</label><input id="cd" className="input" value={confirmText} onChange={e => setConfirmText(e.target.value)} /></div>}
        <div className="field"><label htmlFor="dpw">{t("Password")}</label><PasswordInput id="dpw" autoComplete="current-password" value={pw} onChange={e => setPw(e.target.value)} /></div>
        <ErrorNote error={m.error} />
        <button className="btn danger" disabled={!pw || blocked || m.isPending} onClick={() => m.mutate()}><Trash2 size={16} />{mode === 'delete' ? t("Schedule deletion") : t("Deactivate account")}</button>
      </div>
    </Page>
  );
}

export function Legal() {
  const q = useQuery({ queryKey: ['legal'], queryFn: privacy.contacts, retry: (n, e) => !(e instanceof ApiError) && n < 2 });
  return (
    <div className="stack">
      <PageHead eyebrow={t("Trust & safety")} title={t("Terms, privacy & safety")} />
      <div className="card pad stack small">
        <b>{t("Community guidelines (summary)")}</b>
        <ul style={{ margin: 0, paddingLeft: 18 }} className="muted">
          <li>{t("Be kind. No harassment, hate, threats or targeted abuse — anonymous or not.")}</li>
          <li>{t("Zero tolerance for child sexual exploitation. We report it to the authorities.")}</li>
          <li>{t("No spam, scams, impersonation or illegal content.")}</li>
          <li>{t("Every photo and video passes a safety review before it is shown publicly. Anything flagged or uncertain is checked by a person.")}</li>
        </ul>
        <div className="note warn small">Legal texts (Terms of Service, Privacy Policy) must be finalised by the owner and counsel before public beta.</div>
      </div>
      <div className="card pad stack small">
        <b>{t("Legal & privacy contacts")}</b>
        {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !q.data.contacts.length ? <span className="muted">Contacts not yet published (owner action before launch).</span>
          : q.data.contacts.map((c, i) => <div key={i}>{c.role}: {c.name} {c.email}</div>)}
      </div>
    </div>
  );
}

/** Language: a full list like other apps. Open to everyone (signed out too), since the footer links here for visitors.
 *  Choosing one saves it on this device (bb.lang) and reloads the app in that language. */
export function LanguageSettings() {
  const { account } = useAuth();
  const cur = lang();
  return (
    <div className="stack">
      <PageHead eyebrow={t("Settings")} title={t("Language")}>
        {account ? <Link to="/settings" className="btn sm ghost">{t("← All settings")}</Link> : <Link to="/" className="btn sm ghost">{t("Back to Basubasa")}</Link>}
      </PageHead>
      <div className="card list" role="radiogroup" aria-label={t("Language")}>
        {LANGS.map(l => (
          <button key={l.code} role="radio" aria-checked={cur === l.code} lang={l.code} onClick={() => cur !== l.code && setLang(l.code)}>
            <span style={{ flex: 1, fontWeight: cur === l.code ? 700 : 500 }}>{l.label}</span>
            {cur === l.code && <Check size={18} color="var(--primary-ink)" aria-hidden />}
          </button>
        ))}
      </div>
      <p className="tiny muted" style={{ margin: 0 }}>{t("Changes the app's buttons and menus. Posts are shown as their authors wrote them. Policies are in English, which is the version that applies.")}</p>
    </div>
  );
}

function Appearance() {
  const { theme, setTheme } = useTheme();
  return (
    <div className="card pad stack" style={{ gap: 10 }}>
      <div><b className="h2">{t("Appearance")}</b><div className="small muted">{t("Light when you want it, dark when you don’t.")}</div></div>
      <div className="row between wrap" style={{ gap: 10 }}><span style={{ fontWeight: 600 }}>{t("Display theme")}</span>
        <div className="segmented" role="group" aria-label={t("Display theme")} style={{ flex: '1 1 210px', maxWidth: 300 }}>
          {(['light', 'dark', 'system'] as const).map(m => <button key={m} aria-pressed={theme === m} onClick={() => setTheme(m)}>{({ light: t('Light'), dark: t('Dark'), system: t('System') })[m]}</button>)}
        </div>
      </div>
    </div>
  );
}

const APPEAL_WINDOW_MS = 183 * 24 * 3600 * 1000;
const APPEAL_STATUS: Record<MyAppeal['status'], string> = { pending: t("Review requested: a person will look at it"), upheld: t("Appeal accepted: decision reversed"), rejected: t("Appeal reviewed: decision stands") };

export function Decisions() {
  const q = useQuery({ queryKey: ['decisions'], queryFn: privacy.decisions });
  const a = useQuery({ queryKey: ['my-appeals'], queryFn: appeals.mine });
  const [open, setOpen] = useState<Decision | null>(null);
  const byDecision = new Map((a.data?.appeals ?? []).map(x => [x.decisionId, x]));
  const canAppeal = (d: Decision) => a.isSuccess && !a.data.unavailable && d.appealAvailable && !/^appeal_/.test(d.decisionType) && !byDecision.has(d.id) &&
    Date.now() <= (d.appealDeadline ? new Date(d.appealDeadline).getTime() : new Date(d.decidedAt ?? d.createdAt).getTime() + APPEAL_WINDOW_MS);
  return (
    <Page title={t("Decisions about my content")}>
      <p className="small muted" style={{ margin: 0 }}>{t("When moderators act on your content or account, the decision and its reasons appear here. If you think a decision is wrong, you can ask for a review: a person will look at it.")}</p>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !q.data.decisions.length ? <div className="card pad muted small">{t("No decisions have been made about your content.")}</div> : (
        <div className="card list">{q.data.decisions.map((d: Decision) => {
          const ap = byDecision.get(d.id);
          return (
            <div key={d.id} style={{ display: 'block' }}>
              <div className="row between wrap"><b style={{ textTransform: 'capitalize' }}>{d.decisionType.replace(/_/g, ' ')}</b><span className="tiny muted">{ago(d.decidedAt ?? d.createdAt)}</span></div>
              {d.explanation && <p className="small" style={{ margin: '4px 0' }}>{d.explanation}</p>}
              <div className="row wrap tiny muted" style={{ gap: 8 }}>
                {d.contentType && <span className="chip">{d.contentType}</span>}
                {d.legalBasis && <span>Basis: {d.legalBasis}</span>}
                {d.automatedDetection && <span className="chip">{t("Automated detection")}</span>}
                {ap && <span className={`chip${ap.status === 'upheld' ? ' gold' : ''}`}>{APPEAL_STATUS[ap.status]}</span>}
              </div>
              {ap?.decisionNote && <p className="small" style={{ margin: '4px 0' }}><b>{t("Reviewer:")}</b> {ap.decisionNote}</p>}
              {canAppeal(d) && <button className="btn sm" style={{ marginTop: 8 }} onClick={() => setOpen(d)}><Scale size={14} />{t("Ask for a review")}</button>}
            </div>
          );
        })}</div>
      )}
      {open && <AppealDialog decision={open} onClose={() => setOpen(null)} />}
      <p className="small muted" style={{ margin: 0 }}>You can ask for a review for six months after a decision, and we aim to answer within 14 days. Can't sign in? Email {LEGAL_CONTACTS.appeals ?? 'us'} from your account email. <Link to="/moderation#5-appeals" style={{ color: 'var(--primary-ink)', fontWeight: 700 }}>{t("How appeals work")}</Link></p>
    </Page>
  );
}

function AppealDialog({ decision, onClose }: { decision: Decision; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const len = reason.trim().length;
  const m = useMutation({
    mutationFn: () => appeals.submit(decision.id, reason.trim()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['my-appeals'] }); },
  });
  return (
    <Dialog title={t("Ask for a review")} onClose={onClose}>
      {m.isSuccess ? (
        <div className="stack" style={{ gap: 10 }}>
          <p className="small" style={{ margin: 0 }}>{m.data?.notice ?? t("Thanks. A person will review this decision. You will see the result on this page.")}</p>
          <button className="btn primary" onClick={onClose}>{t("Done")}</button>
        </div>
      ) : (
        <div className="stack" style={{ gap: 10 }}>
          <p className="small muted" style={{ margin: 0 }}>{tr("Decision: {decision}. Tell us why you think it was wrong. A person, not only an automated system, will review it. You can ask once per decision.", { decision: <b style={{ textTransform: 'capitalize' }}>{decision.decisionType.replace(/_/g, ' ')}</b> })}</p>
          <div className="field"><label htmlFor="appeal-reason">{t("Why should we look again?")}</label>
            <textarea id="appeal-reason" className="textarea" maxLength={2000} rows={5} value={reason} onChange={e => setReason(e.target.value)} />
            <span className="hint">{len < 20 ? `At least 20 characters (${len}/20)` : `${len}/2000`}</span></div>
          {m.isError && <ErrorNote error={m.error} />}
          <button className="btn primary" disabled={len < 20 || m.isPending} onClick={() => m.mutate()}>{t("Send for review")}</button>
        </div>
      )}
    </Dialog>
  );
}

/** Downloads a completed export through the authenticated API (GET /privacy/data-requests/:id/export). */
async function downloadExport(id: string) {
  const { blob, filename } = await apiBlob(`/privacy/data-requests/${encodeURIComponent(id)}/export`);
  const url = URL.createObjectURL(blob); const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

function ExportButton({ id }: { id: string }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(null);
  return <span className="stack" style={{ gap: 4, alignItems: 'flex-end' }}>
    <button className="btn sm soft" disabled={busy} onClick={async () => { setBusy(true); setError(null); try { await downloadExport(id); } catch (e) { setError(e); } finally { setBusy(false); } }}>{busy ? t("Preparing…") : t("Download")}</button>
    {error ? <span className="tiny" style={{ color: 'var(--danger)' }}>{(error as Error).message}</span> : null}
  </span>;
}
