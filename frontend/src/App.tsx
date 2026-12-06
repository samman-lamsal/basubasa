import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './auth/AuthContext';
import { Layout } from './components/Layout';
import { Empty, Spinner } from './components/ui';
import { ForgotPassword, Login, Recover, Register, ResetPassword, VerifyEmail } from './pages/Auth';
import { Home, PostDetail, Saved } from './pages/Feed';
import { AnonymousSpace, Reels } from './pages/Media';
import { Explore, FollowList, FollowRequests, Me, Notifications, ProfilePage } from './pages/People';
import { LEGAL_DOCS, LegalDocPage, LegalHub } from './pages/LegalPages';
import { PublicIllegalNotice } from './pages/PublicIllegalNotice';
import { LegalNotices } from './pages/LegalNotices';
import { AgeSettings, DataRights, Deactivate, Decisions, EditProfile, LanguageSettings, MyReports, PasswordSettings, PrivacySettings, SessionSettings, SettingsHome } from './pages/Settings';
import { ModerationQueue } from './pages/Moderation';
import { t } from './i18n';
import { PageMeta } from './components/PageMeta';

function RequireAuth({ children }: { children: ReactNode }) {
  const { account, ready } = useAuth();
  const loc = useLocation();
  if (!ready) return <Spinner />;
  if (!account) return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />;
  return <>{children}</>;
}
function GuestOnly({ children }: { children: ReactNode }) {
  const { account, ready } = useAuth();
  if (!ready) return <Spinner />;
  return account ? <Navigate to="/" replace /> : <>{children}</>;
}
const A = (el: ReactNode) => <RequireAuth>{el}</RequireAuth>;

export default function App() {
  const { ready } = useAuth();
  if (!ready) return <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}><Spinner /></div>;
  return (
    <>
    <PageMeta />
    <Routes>
      <Route path="/login" element={<GuestOnly><Login /></GuestOnly>} />
      <Route path="/register" element={<GuestOnly><Register /></GuestOnly>} />
      <Route path="/verify-email" element={<VerifyEmail />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/recover" element={<Recover />} />
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="/p/:postId" element={<PostDetail />} />
        <Route path="/u/:username" element={<ProfilePage />} />
        <Route path="/u/:username/followers" element={<FollowList kind="followers" />} />
        <Route path="/u/:username/following" element={<FollowList kind="following" />} />
        <Route path="/explore" element={<Explore />} />
        <Route path="/search" element={<Explore />} />
        <Route path="/anonymous" element={<AnonymousSpace />} />
        <Route path="/reels" element={<Reels />} />
        <Route path="/legal" element={<LegalHub />} />
        {/* PL-1: public notice channel (no sign-in) */}
        <Route path="/report-illegal-content" element={<PublicIllegalNotice />} />
        {LEGAL_DOCS.map(d => <Route key={d.path} path={d.path} element={<LegalDocPage path={d.path} />} />)}
        <Route path="/me" element={A(<Me />)} />
        <Route path="/notifications" element={A(<Notifications />)} />
        <Route path="/saved" element={A(<Saved />)} />
        <Route path="/follow-requests" element={A(<FollowRequests />)} />
        <Route path="/settings" element={A(<SettingsHome />)} />
        <Route path="/settings/language" element={<LanguageSettings />} />
        <Route path="/settings/decisions" element={A(<Decisions />)} />
        {/* Moderator tools. /moderation is the public Moderation & Appeals policy (LEGAL_DOCS), which matched first. */}
        <Route path="/admin/moderation" element={A(<ModerationQueue />)} />
        {/* B-1: admin-only legal-notice dashboard (server enforces requireAdmin) */}
        <Route path="/admin/legal-notices" element={A(<LegalNotices />)} />
        <Route path="/settings/profile" element={A(<EditProfile />)} />
        <Route path="/settings/privacy" element={A(<PrivacySettings />)} />
        <Route path="/settings/age" element={A(<AgeSettings />)} />
        <Route path="/settings/password" element={A(<PasswordSettings />)} />
        <Route path="/settings/sessions" element={A(<SessionSettings />)} />
        <Route path="/settings/reports" element={A(<MyReports />)} />
        <Route path="/settings/data" element={A(<DataRights />)} />
        <Route path="/settings/deactivate" element={A(<Deactivate />)} />
        <Route path="*" element={<div className="card"><Empty title={t("Page not found")} /></div>} />
      </Route>
    </Routes>
    </>
  );
}
