# Basubasa V1: source-to-policy audit

> **REVIEW DRAFT. Not legally approved.** Internal working document for the owner and for qualified legal and privacy reviewers. Audited 2026-11-07 against the workspace source, the r11 review candidate, the local staging database and the React frontend.

Every statement in the user-facing drafts must trace to a row here. Anything not established from source is marked **[OWNER/LEGAL DECISION REQUIRED]** and listed in `LEGAL_OWNER_DECISIONS.md`.

## 1. Product scope at launch

| Fact | Source | Policy consequence |
|---|---|---|
| Recommended V1 launch is text-first: posts, comments, reactions, saves, follows, blocks, search, notifications, reports, moderator tools, settings, data rights. | `BASUBASA_V1_LAUNCH_BLOCKERS.md` | Policies describe text features as live. Media is described as "when enabled". |
| Photo, avatar and Reel uploads are off (`VITE_MEDIA_UPLOADS_ENABLED=false`). Stories, Highlights, music, the GIF picker and copyright-notice routes are flag-gated off (`BASUBASA_*_ENABLED`). | `frontend/src/lib/config.ts`, `routes/copyright.js:54`, `routes/music.js:15`, `routes/reelAudioRights.js:28` | No policy may describe these as available. Media, music and copyright-portal text is conditional. |
| Advertising (Google AdSense) is off. It loads only with the release flag, a publisher ID, a slot, a signed-in user, and recorded `third_party_sharing` consent. Never placed beside anonymous content. | `components/AdSlot.tsx` | Cookie policy says no ads or advertising storage today. |
| No analytics SDK, no tracking pixels, no third-party fonts. Fonts are bundled locally. | grep of `frontend/src`, `index.html`, `package.json` | "We do not use analytics or advertising trackers" is true today. |

## 2. Accounts, identity and authentication

| Fact | Source | Policy consequence |
|---|---|---|
| Two account types: `normal` (personal: username, display name) and `anonymous` (dedicated anonymous account). Both register with email and password. | `routes/auth.js:25-54`, `accounts.account_type` | Terms and Privacy describe both. Email is required for anonymous accounts too. |
| Anonymous content appears under per-context public aliases (`anonymous_aliases`: `public_alias`, `context_id`). Unlinkability of aliases was tested. | `anonymous_aliases` table; feature matrix | Public anonymity holds **toward other users**. Basubasa retains the internal link (account → aliases → email). Absolute anonymity must not be promised. |
| Email verification is required before full use. Password reset and email change use time-limited tokens. | `routes/auth.js`, `email_verification_tokens`, `emailChange` route | Email is used for transactional messages. **No email provider is configured yet.** |
| Sessions: `sessions` stores the account, a **hash** of the refresh token, created, expires and revoked. No IP address or device data in sessions. | `sessions` columns | Privacy: session data is minimal. |
| Passwords are stored as hashes (`password_hash`). | `accounts` columns | Can say passwords are stored hashed. No absolute security claims. |
| Frontend: access token in memory. Rotating refresh token in `sessionStorage` (per tab, cleared when the tab closes). Theme preference in `localStorage` key `bb.theme`. **No cookies are set** by frontend or API. | `api/client.ts:14-25`, `components/ui.tsx:98-106`; no `res.cookie` in backend | Cookie policy inventory: three items, all strictly necessary or user-requested preference. |
| Deactivate, reactivate, request deletion (30-day grace) and cancel deletion all work (tested 14/14). | `routes/auth.js`, `accountDeletionSafe.js` (`ACCOUNT_DELETION_DELAY = "30 days"`) | Data-rights doc states the 30-day grace exactly. |

## 3. Age and minors

| Fact | Source | Policy consequence |
|---|---|---|
| **Date of birth is not collected at registration.** It is declared later in Settings → Age. | `routes/auth.js` (no DOB), `routes/accountSettings.js:119` | Minimum age is not enforced at sign-up today. This is a launch decision (see decisions). |
| A declared DOB that gives age < 13 is rejected ("outside admission range"). | `services/agePolicy.js:60` | The product's current floor is 13 once a DOB is declared. |
| Age < 18 sets `is_minor=true`. Minors are made ineligible for ads (`minor_account`), and 18+ checks apply to ad eligibility and some child-safety features. | `agePolicy.js:63-90`, `adSafetyService.js:39,110` | Child policy can state ad exclusion for declared minors. |
| A `parental_consent_at` column exists, but **there is no parental-consent feature or route.** | `accounts` columns; no route | Must not claim parental consent functionality. |
| Media of a minor-flagged uploader is never auto-published (AI-first `minor_account` → human review). | `20261115_ai_first_media_moderation_REVIEW_ONLY.sql` | Can state for the media release. |

## 4. Content, reports, moderation

| Fact | Source | Policy consequence |
|---|---|---|
| Users can create posts (lifetimes 24 h, 7 d, 30 d or Forever), comments, replies, reactions (like/dislike), saves, follows, follow requests (private accounts) and blocks. Users can delete their own posts. | routes; feature matrix | Terms describe user content. |
| Community reports with reason codes (spam, harassment, hate, violence, sexual content, child safety, self-harm, misinformation, impersonation, other). Reporter identity is not shown to the reported person. | `components/ReportDialog.tsx`, `routes/reports.js` | Guidelines map to these reasons. |
| Illegal-content notices: `POST /privacy/illegal-content-reports`. Works signed in or signed out. Requires a target type and ID, a category (child exploitation, terrorism, hate speech, fraud, counterfeit, privacy violation, defamation, IP, other illegal) and an explanation of at least 20 characters. Optional legal reference, reporter email and name. A receipt is returned. | `routes/privacy.js:258-310` | Moderation policy describes notice contents (aligned with DSA Art. 16). No good-faith statement field yet (see decisions). |
| Moderator actions: claim, dismiss, resolve, remove content, suspend (1–720 h), ban, restrict, unrestrict, unban (admin). A written reason is **required** and kept. | `routes/moderation.js` | Statement of reasons is supported. |
| The affected user can view "decisions about my content" (`GET /privacy/moderation-decisions`): decision type, legal basis, explanation, content type, `automatedDetection`, `appealAvailable`, `appealDeadline`. | `routes/privacy.js:228-256` | Statement-of-reasons display exists. |
| **There is no general route to submit an appeal of a moderation decision.** Appeal routes exist only for copyright (`/copyright/notices/:id/appeal`) and Reel-audio cases, and both are flag-gated off. | grep `appeal` in routes | **Gap:** appeals must be handled by a manual channel until built (see decisions). Never promise in-app appeals. |
| Reporters see their report status in Settings → My reports. | `GET /reports/mine` | Reporters are told outcomes. |
| Transparency summary endpoint exists (`/privacy/transparency/summary`). | `routes/privacy.js` | Can reference transparency reporting as a capability. |

## 5. Media safety, AI moderation and child safety (media release)

| Fact | Source | Policy consequence |
|---|---|---|
| Uploaded media stays private (`public_delivery_status=pending`) until approved. | `media_assets`, `routes/mediaReview.js` | "Not public until it passes review." |
| AI scan: OpenAI `omni-moderation-latest` analyses images and sampled video frames. Only **category flags and a content hash** are stored, never the image or a URL. A malformed provider response fails closed (scan error, never a "clear"). | `services/openaiModeration.js`, `mediaSafetyWorker.js:181-200`, classification evidence 14/14 | Disclose OpenAI as a processor **when media is enabled**. No thresholds disclosed. |
| AI-first policy (review candidate, **auto-publish OFF**): low-risk media may later auto-publish. Flagged or uncertain media goes to human review. Dangerous categories are quarantined. Every automated decision is appended to an audit table. | `20261115_ai_first…sql` | AI disclosure: describe the model without thresholds. Say automatic publication is not active. |
| Child safety (D32 candidate): suspected CSAM is quarantined (never public), an urgent child-safety report is created, evidence is held indefinitely, the uploader is restricted, and it is excluded from ordinary moderator previews. | `20261115_D32…sql` | Child policy. |
| A specialised CSAM hash provider is **not yet chosen or configured**. | `csamHashProvider.js` (no provider registered) | Must not name a provider. |
| Moderator preview is blurred by default, with a deliberate reveal. Quarantined media is never previewed. | `pages/MediaReview.tsx` | Can mention staff-wellbeing protections. |

## 6. Copyright and licensed media

| Fact | Source | Policy consequence |
|---|---|---|
| A copyright notice system exists (cases, events, strikes, appeals). Notice fields: claimant signature, good-faith and accuracy attestations, evidence URL. It is **flag-gated off** and requires a Basubasa account. | `routes/copyright.js:61-160`, `basubasa_copyright_*` tables | Policy routes copyright notices through a designated contact until the portal is enabled. |
| Copyright strikes exist (`basubasa_copyright_strikes`). Active strikes raise account risk and block ad eligibility. A repeat-infringer **termination threshold is not defined** in source. | `adSafetyService.js:109`, AI-first SQL | A repeat-infringer policy is required. The threshold is an owner decision. |
| Licensed music and Reel audio rights routes exist but are disabled. A Reel-audio delivery hold mutes the source when rights cases apply. | `routes/music.js`, `reelAudioDeliveryHold.js` | Licensed-audio text is conditional ("when available"). |
| No DMCA designated agent is registered. | — | Must not claim safe harbour. Registration is a launch task. |

## 7. Data rights, deletion, retention

| Fact | Source | Policy consequence |
|---|---|---|
| Data-subject requests: access, portability, rectification, erasure, restriction, objection. At most 3 open at once. The API response says "within 30 days". | `routes/privacy.js:71-110` | Data-rights doc lists exactly these six types. |
| Export download: available only to the owner, only for a completed export, within **7 days** of processing and before `expires_at`. Expired ciphertext is purged. | `dsrExportDelivery.js:45-64`, `dsrExportRetention.js` | Export expiry: 7 days. |
| Export completion requires the approved privacy inventory (406 decisions). Until then exports cannot complete. | blockers B2 | Launch blocker. The policy must not promise exports before approval. |
| Account erasure: request, then a 30-day grace (cancellable), then deletion. With the reviewed HIDE migration, other users' comments under your content are hidden behind identity-free tombstones rather than deleted. Reports, moderation records and legal/rightsholder records are **retained** and can block deletion until resolved. | `accountDeletionSafe.js:9-23,56-163` | Data-rights doc explains HIDE and retained records truthfully. |
| Retention periods are configured in `basubasa_retention_policies` (sessions 90 d, email tokens 7 d, password-reset tokens 1 d, moderation actions 2190 d (6 y), reports 2190 d, copyright cases 2190 d, deletion grace 30 d, access logs 365 d, notifications 180 d, expired stories 1 d). **The automatic cleanup worker is REVIEW_ONLY and not active.** | DB table; `retentionCleanupWorker_REVIEW_ONLY.cjs` (`RELEASE_APPROVED_IN_SOURCE=false`) | Present these as **proposed** periods pending approval and activation. |
| Legal and safety holds: `basubasa_media_cleanup_holds` (child-safety investigation: no expiry). Copyright and audio holds. | D32, schema | "Content may be retained under a legal or safety hold." |
| Consent records: purpose (terms_of_service, data_processing, marketing_email, analytics, third_party_sharing, push_notifications), version, action, **IP address**, user-agent **hash**. Terms consent cannot be withdrawn except by deleting the account. | `routes/privacy.js:162-215` | Privacy discloses IP storage on consent records. |

## 8. Network, logs and abuse prevention

| Fact | Source | Policy consequence |
|---|---|---|
| nginx access logs are enabled on the staging config (standard format: IP, time, request, status, user agent). The API's structured logs observed locally do not include IP addresses. | `deploy/…/nginx/basubasa-staging.conf:55`; API log lines | Privacy: IP, user agent and request data in server logs. Proposed retention 365 d **[decision]**. |
| Rate limiting by request source (per IP) on login, signup and email endpoints. | `app.js:146-192` | Abuse-prevention processing of IP. |

## 9. Infrastructure and processors

| Processor | Status | Source |
|---|---|---|
| VPS hosting (Linode/Akamai was inventoried) | **[OWNER: confirm provider and region]** | earlier host inventory |
| Email delivery | **Not configured [OWNER]** | blockers D1 |
| OpenAI (moderation API) | Only when media is enabled; key not configured locally | `openaiModeration.js` |
| Specialised CSAM hash provider | **Not chosen [OWNER/LEGAL]** | `csamHashProvider.js` |
| Cloudflare R2 object storage | Code present, cutover **not approved** (`RELEASE_APPROVED_IN_SOURCE=false`). Launch uses local disk. | R2 services |
| Google AdSense | Off | `AdSlot.tsx` |

## 10. Legal contacts and entity

`GET /privacy/legal/contacts` returns **no contacts** today. Not established in source: entity, address, representative, privacy contact, DMCA agent, governing law. All are **[OWNER/LEGAL DECISION REQUIRED]**.

## 11. Research basis (for reviewers; not legal advice)

- **DMCA (US).** Safe harbour needs a designated agent registered electronically with the US Copyright Office: legal name, address, email, phone, domains. The same details must be posted on the site, and the registration renewed every 3 years. It also needs a reasonably implemented repeat-infringer policy (17 U.S.C. §512(c)(2), §512(i)).
- **EU DSA.**
  - Art. 16: notice elements (explanation, exact location, notifier name/email except certain CSAM cases, good-faith statement), plus a receipt confirmation.
  - Art. 17: statement of reasons, including the use of automated means.
  - Art. 20: an internal complaint system for at least 6 months, free and electronic; decisions not solely automated.
- **GDPR Art. 8.** Digital-consent age 13–16, varying by member state; the UK is 13.
- **COPPA (US).** Applies to under-13s for child-directed services or where there is actual knowledge.
- **UK Online Safety Act.** An illegal-content risk assessment and a children's access assessment for in-scope user-to-user services; new services have 3 months.
- **Google AdSense.** A Google-certified IAB-TCF CMP is required for personalised ads in the EEA/UK/Switzerland.
- **Nepal Individual Privacy Act 2075.** Consent for collecting personal data; guardian consent for children's data; protection against unauthorised disclosure.
- **India IT Rules 2021.** A grievance officer must acknowledge complaints in 24 h and resolve them in 15 days; some content types have shorter takedown windows.
