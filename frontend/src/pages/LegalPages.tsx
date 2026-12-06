import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Cookie, Copyright, FileText, Gavel, HeartHandshake, Lock, Scale, ShieldCheck, UserRoundCog } from 'lucide-react';
import { ApiError } from '../api/client';
import { privacy } from '../api/endpoints';
import { ErrorNote, PageHead, Spinner } from '../components/ui';
import { LegalDoc } from '../components/LegalDoc';
// Single source of truth: the review drafts in legal_drafts_v1/ (REVIEW DRAFTS, not legally approved).
import terms from '../../../legal_drafts_v1/TERMS_OF_SERVICE.md?raw';
import privacyPolicy from '../../../legal_drafts_v1/PRIVACY_POLICY.md?raw';
import guidelines from '../../../legal_drafts_v1/COMMUNITY_GUIDELINES.md?raw';
import copyright from '../../../legal_drafts_v1/COPYRIGHT_POLICY.md?raw';
import cookies from '../../../legal_drafts_v1/COOKIE_AND_CONSENT_POLICY.md?raw';
import safety from '../../../legal_drafts_v1/CHILD_AND_TEEN_SAFETY_POLICY.md?raw';
import moderation from '../../../legal_drafts_v1/MODERATION_AND_APPEALS_POLICY.md?raw';
import dataRights from '../../../legal_drafts_v1/DATA_RIGHTS_AND_DELETION.md?raw';
import lawEnforcement from '../../../legal_drafts_v1/LAW_ENFORCEMENT_REQUESTS.md?raw';
import { lang, t } from '../i18n';

export const LEGAL_DOCS = [
  { path: '/terms', title: t("Terms of Service"), sub: t("The agreement for using Basubasa"), icon: FileText, source: terms },
  { path: '/privacy', title: t("Privacy Policy"), sub: t("What we collect, why, and your choices"), icon: Lock, source: privacyPolicy },
  { path: '/community-guidelines', title: t("Community Guidelines"), sub: t("What is and isn’t allowed"), icon: HeartHandshake, source: guidelines },
  { path: '/moderation', title: t("Moderation & appeals"), sub: t("Reports, legal notices, AI and human review, appeals"), icon: Gavel, source: moderation },
  { path: '/safety', title: t("Child safety"), sub: t("18+ rule and child-safety protections"), icon: ShieldCheck, source: safety },
  { path: '/copyright', title: t("Copyright Policy"), sub: t("Rights, notices and counter-notices"), icon: Copyright, source: copyright },
  { path: '/data-rights', title: t("Your data & deletion"), sub: t("Exports, correction and account deletion"), icon: UserRoundCog, source: dataRights },
  { path: '/cookies', title: t("Cookies & consent"), sub: t("What we store on your device"), icon: Cookie, source: cookies },
  { path: '/law-enforcement', title: t("Government requests"), sub: t("How we handle police and legal requests"), icon: Scale, source: lawEnforcement },
] as const;

const titleOf = (src: string) => /^# (.*)$/m.exec(src)?.[1] ?? 'Policy';

export function LegalDocPage({ path }: { path: string }) {
  const doc = LEGAL_DOCS.find(d => d.path === path)!;
  return (
    <div className="stack">
      <PageHead eyebrow={t("Basubasa policies · review draft")} title={titleOf(doc.source)} />
      {lang() !== 'en' && <div className="note small">{t("This policy is shown in English. The English version is the one that applies.")}</div>}
      <article className="card pad"><LegalDoc source={doc.source} skipTitle /></article>
      <LegalNav current={path} />
    </div>
  );
}

export function LegalNav({ current }: { current?: string }) {
  return (
    <nav className="card list" aria-label={t("Basubasa policies")}>
      {LEGAL_DOCS.filter(d => d.path !== current).map(d => (
        <Link key={d.path} to={d.path} className="row between" style={{ gap: 12 }}>
          <span className="row" style={{ gap: 12, minWidth: 0 }}><d.icon size={18} /><span style={{ minWidth: 0 }}><b>{d.title}</b><div className="tiny muted">{d.sub}</div></span></span>
          <ChevronRight size={16} />
        </Link>
      ))}
    </nav>
  );
}

/** /legal hub: every policy plus the published legal contacts (empty until the owner publishes them). */
export function LegalHub() {
  const q = useQuery({ queryKey: ['legal'], queryFn: privacy.contacts, retry: (n, e) => !(e instanceof ApiError) && n < 2 });
  return (
    <div className="stack">
      <PageHead eyebrow={t("Trust & safety")} title={t("Terms, privacy & safety")} lede={t("How Basubasa works, what we expect from everyone, and how we handle your data.")} />
      <div className="note warn small">{t("These are review drafts. They have not yet been approved by legal counsel and will change before Basubasa launches publicly.")}</div>
      <LegalNav />
      <div className="card pad stack small">
        <b>{t("Legal & privacy contacts")}</b>
        {q.isPending ? <Spinner /> : q.isError ? <ErrorNote error={q.error} /> : !q.data.contacts.length
          ? <span className="muted">{t("Contacts will be published here before public launch.")}</span>
          : q.data.contacts.map((c, i) => <div key={i}>{c.role}: {c.name} {c.email}</div>)}
      </div>
    </div>
  );
}
