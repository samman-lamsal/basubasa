# Basubasa V1: legal and privacy decisions still required

> **REVIEW DRAFT. Not legally approved.** Each item must be decided by the owner and, where marked, by qualified counsel or a privacy reviewer before the policies are published. The drafts show each one as **[OWNER/LEGAL DECISION REQUIRED: …]**. Nothing here has been invented or assumed.

## A. Identity of the service (required before publication)

**Legal Decision #1 is prepared in `LEGAL_OPERATOR_AND_CONTACTS.md`:** brand vs operator, Option A (individual trading as MASARP STUDIO) or Option B (registered entity), the five contact roles, and the address questions for counsel. Values are set once in `frontend/src/lib/legalOperator.ts`.

| # | Decision | Where it appears | Notes |
|---|---|---|---|
| A1 | Legal entity name and registration number, or individual operator | All documents | Needed for the Terms, the Privacy Policy controller identity and the DMCA filing. |
| A2 | Postal address for legal notices | Terms, Privacy, Copyright | DMCA and DSA contact points need a reachable address. |
| A3 | Contact emails: legal, privacy, abuse/safety, copyright, appeals | All documents; `GET /privacy/legal/contacts` (currently empty) | Publish them through the existing contacts route as well. |
| A4 | Privacy contact / data protection officer (if required) | Privacy Policy | A GDPR DPO depends on scale and core activities. Counsel to advise. |
| A5 | EU representative (GDPR Art. 27) and DSA legal representative (Art. 13) if offering services to the EU without an EU establishment | Privacy, Moderation | Counsel to advise. |
| A6 | UK representative (UK GDPR Art. 27) if serving UK users | Privacy | Counsel to advise. |
| A7 | Governing law and courts / dispute forum | Terms | Nepal law is a likely candidate if operated from Nepal. Consumer-protection rules in users' countries may still apply. |
| A8 | Grievance officer for India (IT Rules 2021) and any other local contact points if serving those markets | Moderation policy | Acknowledge within 24 h, resolve within 15 days. |

## B. Age and minors (high priority; counsel review)

**Legal Decision #2 APPROVED (2026-11-07): 18+ worldwide for V1.** B1–B4 are resolved by that rule (date of birth asked at sign-up and enforced server-side; no parental consent; no minors on any account type). Implemented review-only as D33. Still open: counsel confirmation per jurisdiction, and whether additional age assurance beyond self-declaration is needed in particular markets (e.g. Australia, UK) — B5/B6.

| # | Decision | Notes |
|---|---|---|
| B1 | **Minimum age** for Basubasa (13, 16, or higher) | The product rejects under-13s only when a date of birth is declared. |
| B2 | **Age check at sign-up.** Today no DOB is asked at registration. Decide on a neutral age screen at sign-up (product change), or keep it in Settings. | COPPA "actual knowledge", the UK OSA children's access assessment and GDPR Art. 8 all depend on this. |
| B3 | **Guardian/parental consent.** No parental-consent feature exists. Choose between: (a) set the minimum age high enough that consent isn't needed in the target markets; or (b) build and verify a consent flow before admitting younger users. | Nepal's Privacy Act requires guardian consent for children's data, and Nepal law generally defines a child as under 18. In the EU, ages below the national threshold (13–16) need parental consent. |
| B4 | Whether minors (13–17) may use anonymous accounts | Safety and legal review. |
| B6 | **DECIDED (updated 2026-11-07): escalation model.** **Normal signup = D33**: date of birth → backend/database verify the declared age is 18+ → the account continues. **No third-party ID, document or selfie check at signup**, unless applicable law later makes that necessary. **Stronger age assurance is an escalation only**, for accounts with a credible age concern (a credible `underage_account` report, a regulatory requirement, or a justified risk signal). It is handled as an **age challenge, separate from ordinary moderation** (not a strike or sanction): restriction only where required (regulatory basis or a recorded reason); verification by an **external** provider (no in-house document/selfie checks); **restoration** after verified 18+ at the required level; **closure via the D33 deletion pipeline** only when under 18 is positively confirmed (document/digital-ID methods; an estimate below threshold is not a confirmation → retry or manual review). DOB and verification data stay private and are used only for age eligibility, never advertising. Built review-only and unwired: report reason (live in the report form), `backend/services/ageChallenge.js`, `ageAssuranceProvider.js`, D34 schema (`20261117_D34_age_challenge_schema_REVIEW_ONLY.sql`). **Open:** vendor choice (`AGE_ASSURANCE_PROVIDER_COMPARISON.md`), markets that require escalation or stronger checks, challenge-age, DPA, moderator tooling. Any provider integration is a separate reviewed change. **D34 FROZEN 2026-11-07** after final adjustments: underage report reason hidden unless `VITE_AGE_CHALLENGE_ENABLED` (off until D34 is approved and moderators have a resolution path); confirmed under 18 → immediate controlled closure, sessions revoked, holds kept, no immediate erasure; one appeal within 30 days needing high-assurance 18+, account stays closed meanwhile; facial estimation never confirms under 18; minimal result only. No vendor selected; provider unwired; no further age-system development round. | Owner + counsel |
| B5 | UK Online Safety Act: complete the illegal-content risk assessment and the children's access assessment (within 3 months of launch if in scope) | Compliance task. |

## C. Retention (privacy review)

| # | Decision | Proposed value (configured in DB, **not yet enforced**) |
|---|---|---|
| C1 | Session and refresh-token records | 90 days |
| C2 | Email verification tokens / password reset tokens | 7 days / 1 day |
| C3 | Moderation audit trail, reports, copyright cases | 6 years |
| C4 | Server access logs (IP, user agent, request) | 365 days (consider shorter) |
| C5 | Notifications | 180 days |
| C6 | Consent records (with IP) | Not set: decide |
| C7 | Automated moderation decisions and AI scan summaries | Not set: decide |
| C8 | Data-export files | 7 days (implemented) |
| C9 | Deletion grace period | 30 days (implemented) |
| C10 | Child-safety evidence holds | Indefinite until the legal process ends (implemented). Counsel to confirm the legal basis and any reporting duty (e.g. NCMEC for US-linked services). |
| C11 | Activate the retention cleanup worker after approval | Currently REVIEW_ONLY. |

## D. Processors and transfers

| # | Decision |
|---|---|
| D1 | Hosting provider and server region (Linode/Akamai was inventoried; confirm) |
| D2 | Email provider (none configured; registration needs verification email) |
| D3 | OpenAI moderation API for the media release: data-processing terms, region, retention settings |
| D4 | Specialised CSAM hash-matching provider (PhotoDNA, Google CSAI Match, Thorn Safer…) |
| D5 | Transfer mechanism for EEA/UK users' data leaving those regions (e.g. SCCs) |
| D6 | Cloudflare R2, only if the storage cutover is approved |
| D7 | Google AdSense and a Google-certified IAB TCF CMP, only when ads are approved |

## E. Moderation and appeals (DSA / OSA / IT Rules)

| # | Decision |
|---|---|
| E1 | **Appeals channel. BUILT 2026-11-15 (RC 0643294, SQL 98):** in-app appeal from Settings -> Decisions about my content, decided by a person in Moderation -> Appeals, result shown to the user; email remains the fallback for people who can't sign in. Original note: there was no in-app appeal route for moderation decisions. Interim option: an appeals email address answered by a person, with the decision reviewed by someone other than the original moderator. Long term: build an in-app appeal. (The DSA Art. 20 window is at least 6 months.) |
| E2 | Whether Basubasa is subject to the DSA, the UK OSA, the India IT Rules or other regimes, based on target markets and user numbers |
| E3 | Add a "good-faith / accurate" confirmation to the illegal-content notice form (DSA Art. 16(2)(d)): a small frontend and API change |
| E4 | Response-time commitments. None are guaranteed today. Decide what operations can actually meet before publishing any. |
| E5 | Law-enforcement request policy and contact |
| E6 | Who may access the internal link between an anonymous alias and its account, and when (legal request, child safety, severe abuse) |

## F. Copyright

| # | Decision |
|---|---|
| F1 | Register a DMCA designated agent with the US Copyright Office (fee, 3-year renewal) if seeking US safe harbour. Until then, claim no safe-harbour status. |
| F2 | Repeat-infringer threshold (number of valid strikes before termination) and strike expiry |
| F3 | Enable the in-app copyright portal or keep email notices; the portal currently requires an account |
| F4 | Music and audio licensing partners before music features open |

## G. Terms acceptance and consent

| # | Decision |
|---|---|
| G1 | Terms and Privacy version identifiers (e.g. `2026-xx-xx`) |
| G2 | Record Terms acceptance server-side. The consent API supports `terms_of_service`, but registration does not record it yet. Sign-up shows an unticked, required acknowledgement in the frontend only. |
| G3 | Whether the platform may send any marketing email. None is sent today, and the `marketing_email` consent purpose stays unused. |

## H. Publication

| # | Decision |
|---|---|
| H1 | Counsel sign-off on all eight user-facing documents |
| H2 | Effective date and change-notice method (email, in-app) |
| H3 | Translations (e.g. Nepali) if serving those audiences; which language version prevails |

## Launch strategy correction (owner, 2026-11-08)

- **Target: public worldwide launch with open registration.** The invite-only beta is no longer the milestone; an internal smoke test replaces it.
- Do not weaken security, privacy, child safety, copyright or regulatory compliance to launch sooner.
- Text-first V1 is acceptable; unfinished media stays disabled.
- AdSense stays prepared but disabled until approved and consent-compliant.
- Earlier "public launch only" items are **reclassified as launch blockers where they apply**: `launch_track_v1/7_PUBLIC_LAUNCH_LEGAL_REQUIREMENTS.md` (PL-1…PL-9). Applicability is per jurisdiction and confirmed by counsel.
- **Consequence for B6/D34:** for UK and Australian users, self-declared DOB alone is likely insufficient (Ofcom highly effective age assurance; eSafety reasonable steps). Owner decision needed: external age assurance for those users, or exclude those markets at launch. D34 stays frozen until that decision.
