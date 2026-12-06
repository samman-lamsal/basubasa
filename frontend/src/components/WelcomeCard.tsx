import { useState } from 'react';
import { Link } from 'react-router-dom';
import { BookOpen, EyeOff, PenLine, UserRound, X } from 'lucide-react';
import type { Account } from '../api/types';
import { t } from '../i18n';
import { tr } from '../i18n/rich';

// First-steps card on the home feed for new accounts (first 14 days). Closing it is remembered on this device only
// (local storage key bb.welcome, listed in the Cookie and Consent Policy). No tracking, nothing sent to the server.
const KEY = 'bb.welcome';
const NEW_ACCOUNT_DAYS = 14;

function isNew(account: Account) {
  if (!account.createdAt) return false;
  const t = new Date(account.createdAt).getTime();
  return Number.isFinite(t) && Date.now() - t < NEW_ACCOUNT_DAYS * 24 * 3600 * 1000;
}

export function WelcomeCard({ account, onWrite }: { account: Account; onWrite: () => void }) {
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(KEY) === 'done'; } catch { return false; } });
  if (hidden || !isNew(account)) return null;
  const close = () => { try { localStorage.setItem(KEY, 'done'); } catch { /* storage blocked: hide for this visit */ } setHidden(true); };
  const anon = account.accountType === 'anonymous';
  const hasProfile = !!(account.profile?.displayName || account.profile?.bio);
  const step = { display: 'flex', gap: 10, alignItems: 'flex-start', padding: '8px 0' } as const;
  // Icons keep their size on narrow screens (flex items shrink by default).
  const ico = { flex: 'none', marginTop: 2 } as const;
  const link = { fontWeight: 700, color: 'var(--primary-ink)' } as const;
  return (
    <section className="card pad" aria-label={t("Welcome to Basubasa")} style={{ position: 'relative' }}>
      <button className="round" onClick={close} aria-label={t("Close the welcome card")} style={{ position: 'absolute', top: 10, right: 10, width: 32, height: 32 }}><X size={16} /></button>
      <b className="h2">{t("Welcome to Basubasa 👋")}</b>
      <p className="small muted" style={{ margin: '4px 40px 8px 0' }}>{t("A calm, text-first place for real conversations. Here's how to get started:")}</p>
      <div className="stack" style={{ gap: 0 }}>
        {!anon && !hasProfile && (
          <div style={step}><UserRound size={18} style={ico} /><div className="small"><Link to="/settings/profile" style={link}>{t("Set up your profile")}</Link>{t(": add a name and a short bio so people know who they're talking to.")}</div></div>
        )}
        <div style={step}><PenLine size={18} style={ico} /><div className="small"><button onClick={onWrite} style={{ ...link, padding: 0, background: 'none', border: 0, cursor: 'pointer', font: 'inherit' }}>{t("Write your first post")}</button>{t(": say hello, share a thought, or answer today's question.")}</div></div>
        {anon ? (
          <div style={step}><EyeOff size={18} style={ico} /><div className="small">{t("This is an anonymous account: other users see only your alias, never who you are.")} <Link to="/anonymous" style={link}>{t("How the anonymous space works")}</Link></div></div>
        ) : (
          <div style={step}><EyeOff size={18} style={ico} /><div className="small"><Link to="/anonymous" style={link}>{t("Visit the anonymous space")}</Link>{t(": for things you'd rather say without your name. Other users never see who's behind an anonymous post.")}</div></div>
        )}
        <div style={step}><BookOpen size={18} style={ico} /><div className="small">{tr("Read the {guidelines}. Be kind, keep it legal, and report anything harmful. Photos in posts appear only after a person checks them.", { guidelines: <Link to="/community-guidelines" style={link}>{t("Community Guidelines")}</Link> })}</div></div>
      </div>
      <button className="btn sm ghost" onClick={close} style={{ marginTop: 6 }}>{t("Got it, hide this")}</button>
    </section>
  );
}
