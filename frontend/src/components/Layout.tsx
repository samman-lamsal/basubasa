import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Bell, Clapperboard, Compass, Gavel, Globe, Home, LogOut, Moon, Plus, Search, Settings, Shield, ShieldCheck, Sun, User } from 'lucide-react';
import { notifications } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { ComposerSheet } from './Composer';
import { CreateMenu } from './CreateMenu';
import { Avatar, Logo, useTheme } from './ui';
import { LogoutConfirm } from './LogoutConfirm';
import { useCapabilities } from '../lib/capabilities';
import { AgeGate } from '../pages/AgeGate';
import { LANGS, lang, t } from '../i18n';

function useUnread(enabled: boolean) {
  const q = useQuery({ queryKey: ['unread'], queryFn: notifications.unread, enabled, refetchInterval: 60_000, staleTime: 30_000 });
  return Number(q.data?.unread ?? 0);
}

export function Layout() {
  const { account } = useAuth();
  const [askLogout, setAskLogout] = useState(false);
  const nav = useNavigate();
  const loc = useLocation();
  const { resolved, setTheme } = useTheme();
  const [creating, setCreating] = useState<'menu' | 'post' | null>(null);
  const [q, setQ] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const unread = useUnread(!!account);
  const caps = useCapabilities();
  const username = account?.profile?.username;
  const profileTo = account ? (username ? `/u/${username}` : '/me') : '/login';
  const compose = () => (account ? setCreating('menu') : nav('/login', { state: { from: loc.pathname } }));
  const cls = ({ isActive }: { isActive: boolean }) => (isActive ? 'active' : '');

  useEffect(() => {  // "/" focuses search, as in the concept's keyboard hint
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) && !t.isContentEditable) { e.preventDefault(); searchRef.current?.focus(); }
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, []);

  return (
    <div className="app">
      <aside className="sidebar" aria-label={t("Main navigation")}>
        <Link to="/" style={{ padding: '0 10px' }} aria-label={t("Basubasa home")}><Logo /></Link>
        <div className="tagline">{t("Your world, your way.")}</div>
        <nav className="nav">
          <NavLink to="/" end className={cls}><Home size={20} />{t("Home")}</NavLink>
          <NavLink to="/explore" className={cls}><Compass size={20} />{t("Explore")}</NavLink>
          <NavLink to="/reels" className={cls}><Clapperboard size={20} />{t("Reels")}</NavLink>
          <NavLink to="/anonymous" className={cls}><Shield size={20} />{t("Anonymous space")}</NavLink>
          {account && <NavLink to="/notifications" className={cls}><Bell size={20} />{t("Notifications")}{unread > 0 && <span className="count">{unread > 99 ? '99+' : unread}</span>}</NavLink>}
          <NavLink to={profileTo} className={cls}><User size={20} />{t("Profile")}</NavLink>
        </nav>
        <button className="btn primary block lg" style={{ marginTop: 18 }} onClick={compose}><Plus size={18} />{t("Create")}</button>
        <div className="side-foot">
          {account && <nav className="nav">
            {caps.moderator && <NavLink to="/admin/moderation" className={cls}><Gavel size={20} />{t("Moderation")}</NavLink>}
            <NavLink to="/settings" className={cls}><Settings size={20} />{t("Settings")}</NavLink></nav>}
          {account ? (
            <div className="me-card">
              {account.accountType === 'anonymous' ? <Avatar author={{ type: 'anonymous', alias: '' }} size={34} /> : <Avatar name={account.profile?.displayName || username || account.email} url={account.profile?.avatarUrl} size={34} />}
              <Link to={profileTo} className="meta"><b>{account.accountType === 'anonymous' ? t("Anonymous account") : (account.profile?.displayName || username)}</b><span className="tiny muted">{username ? '@' + username : t("Private identity")}</span></Link>
              <button className="icon-btn" aria-label={t("Log out")} title={t("Log out")} onClick={() => setAskLogout(true)}><LogOut size={17} /></button>
              {askLogout && <LogoutConfirm onClose={() => setAskLogout(false)} />}
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}><Link className="btn primary block" to="/register">{t("Join Basubasa")}</Link><Link className="btn block" to="/login">{t("Log in")}</Link></div>
          )}
        </div>
      </aside>

      <div className="center">
        <header className="topbar">
          <Link to="/" className="mobile-brand" aria-label={t("Basubasa home")}><Logo small /></Link>
          <form className="search-pill" role="search" onSubmit={e => { e.preventDefault(); if (q.trim()) nav(`/explore?q=${encodeURIComponent(q.trim())}`); }}>
            <Search size={17} />
            <input ref={searchRef} placeholder={t("Search Basubasa")} aria-label={t("Search")} maxLength={256} value={q} onChange={e => setQ(e.target.value)} />
            <kbd aria-hidden>/</kbd>
          </form>
          <div className="top-actions">
            <button className="round" aria-label={resolved === 'dark' ? t("Switch to light mode") : t("Switch to dark mode")} onClick={() => setTheme(resolved === 'dark' ? 'light' : 'dark')}>{resolved === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button>
            {account ? <>
              <Link className="round" to="/notifications" aria-label={t("Notifications")}><Bell size={18} />{unread > 0 && <span className="dot" />}</Link>
              <Link className="round hide-xs" to={profileTo} aria-label={t("Profile")}><User size={18} /></Link>
              {/* Moderators: the sidebar (only place with the Moderation link) is hidden under 1000px, so offer it here. */}
              {caps.moderator && <Link className="round no-side" to="/admin/moderation" aria-label={t("Moderation")} title={t("Moderation")}><Gavel size={18} /></Link>}
              <Link className="round" to="/settings" aria-label={t("Settings")} title={t("Settings")}><Settings size={18} /></Link>
            </> : <Link className="btn primary sm" to="/login">{t("Log in")}</Link>}
          </div>
        </header>

        <div className="content">
          <main className="column" id="main">
            {/* D33: signed-in accounts with unconfirmed age see the age check instead of the app (policy pages stay readable). */}
            {account?.ageStatus === 'unknown' && !/^\/(terms|privacy|community-guidelines|moderation|safety|copyright|data-rights|cookies|legal|law-enforcement)$/.test(loc.pathname)
              ? <AgeGate /> : <Outlet />}
            <div className="footer-inline"><SiteFooter /></div></main>
          <aside className="rightbar" aria-label={t("Discover")}>
            <div className="card pad stack" style={{ gap: 12 }}>
              <div className="row between"><b className="h2" style={{ fontSize: 15 }}>{t("Today’s spotlight")}</b><span className="dot" style={{ position: 'static' }} /></div>
              <img className="spotlight-img" src="/art/sunset-coast.svg" alt="" loading="lazy" />
              <div className="eyebrow" style={{ fontSize: 10 }}>{t("The people make the place")}</div>
              <b className="h2">{t("More than a feed.")}</b>
              <p className="small muted" style={{ margin: 0 }}>{t("Discover small moments, shared passions and beautiful perspectives.")}</p>
              <Link to="/explore" className="small" style={{ color: 'var(--primary-ink)', fontWeight: 700 }}>{t("Explore the world →")}</Link>
            </div>
            <div className="card pad stack" style={{ gap: 10 }}>
              <div className="row"><ShieldCheck size={18} color="var(--ok)" /><b>{t("Safety first")}</b></div>
              <p className="small muted" style={{ margin: 0 }}>{t("Every photo and video passes a safety check before anyone else sees it. Reports are confidential.")}</p>
              <Link to="/community-guidelines" className="small" style={{ color: 'var(--primary-ink)', fontWeight: 700 }}>{t("Community guidelines →")}</Link>
            </div>
            <SiteFooter />
          </aside>
        </div>
      </div>

      <nav className="bottomnav" aria-label={t("Main navigation")}>
        <NavLink to="/" end className={cls}><Home size={21} />{t("Home")}</NavLink>
        <NavLink to="/explore" className={cls}><Compass size={21} />{t("Explore")}</NavLink>
        <button onClick={compose} aria-label={t("Create")}><span className="fab"><Plus size={24} /></span>{t("Create")}</button>
        <NavLink to="/reels" className={cls}><Clapperboard size={21} />{t("Reels")}</NavLink>
        <NavLink to={profileTo} className={cls}><User size={21} />{t("Profile")}</NavLink>
      </nav>

      {creating === 'menu' && <CreateMenu onPost={() => setCreating('post')} onClose={() => setCreating(null)} />}
      {creating === 'post' && <ComposerSheet onClose={() => setCreating(null)} />}
    </div>
  );
}

/** Policy links (in the right rail on wide screens, under the page content otherwise). */
function SiteFooter() {
  const { account } = useAuth();
  return (
    <footer className="site-footer tiny muted">
      <nav className="legal-links" aria-label={t("Policies")}>
        <Link to="/terms">{t("Terms")}</Link><Link to="/privacy">{t("Privacy")}</Link><Link to="/community-guidelines">{t("Guidelines")}</Link>
        <Link to="/moderation">{t("Moderation")}</Link><Link to="/safety">{t("Safety")}</Link><Link to="/copyright">{t("Copyright")}</Link><Link to="/cookies">{t("Cookies")}</Link>
        <Link to="/report-illegal-content">{t("Report illegal content")}</Link>
      </nav>
      {/* Signed-in people change language in Settings; visitors can't open Settings, so they get this link to the same page. */}
      {!account && <Link to="/settings/language" className="lang-link"><Globe size={13} aria-hidden />{LANGS.find(l => l.code === lang())?.label}</Link>}
      <span>© {new Date().getFullYear()} Basubasa</span>
    </footer>
  );
}
