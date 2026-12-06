# Legal Decision #2: minimum age and sign-up age screening

> **OWNER DECISION APPROVED 2026-11-07: Option A, 18+ WORLDWIDE for V1** (no country-specific lower ages, no parental-consent or youth accounts). Implemented as review-only change **D33** (`review_handoff_20261116_D33/`); still requires independent review and counsel confirmation before release.
>
> Original brief: Sign-up behaviour stays exactly as it is until the owner explicitly approves an option and counsel confirms it. Prepared 2026-11-07. Research summaries are background for counsel, not legal advice.

## 1. What the product does today (verified in source)

| Behaviour | Source |
|---|---|
| **No age or date of birth is asked at sign-up.** Registration takes account type, email, password, and (personal accounts) username and display name. | `backend/routes/auth.js:25` |
| A date of birth can be declared later in **Settings → Age**. An age under 13 is rejected ("outside admission range"). | `backend/services/agePolicy.js:60` |
| Ages 13–17 set `is_minor=true`: ad-ineligible, and media is never auto-published. | `agePolicy.js:63-90`, AI-first SQL |
| A `parental_consent_at` column exists, but **there is no parental-consent feature.** | `accounts` schema |
| The sign-up checkbox (unticked, required) says the user meets "the minimum age in the Terms". The number itself is still a placeholder. | `frontend/src/pages/Auth.tsx` |

**Consequence:** today Basubasa has no way to know a user's age at sign-up, and no way to obtain parental consent. Whatever minimum age is chosen must be one the product can honestly enforce without parental consent.

## 2. Legal landscape (summaries for counsel to verify)

| Jurisdiction | Rule relevant to Basubasa |
|---|---|
| **United States (COPPA)** | Under-13s. A general-audience service is covered when it has actual knowledge that a user is under 13. The amended Rule is fully in force since 22 April 2026. Age screening must be neutral: it must not default to an age or encourage false entry, and open-field date-of-birth entry is the FTC's example. |
| **EU (GDPR Art. 8)** | Where consent is relied on, the digital-consent age is 16 by default; member states set 13–16 (e.g. 13 in Belgium, Denmark, Sweden; 14 in Italy and Spain; 15 in France; 16 in Germany, Ireland, the Netherlands). Below it, parental consent is needed. The DSA also requires a high level of privacy, safety and security for minors. |
| **United Kingdom** | Digital-consent age 13 (UK GDPR). The Online Safety Act requires a children's access assessment; a service can conclude children can't access it only with effective age assurance. Child-safety duties apply otherwise. |
| **Australia** | Since 10 December 2025, age-restricted social media platforms must take reasonable steps to prevent under-16s from holding accounts. Parental consent cannot override this. Methods aren't prescribed, but government ID can't be the only option. Coverage is decided by definition and eSafety assessment. |
| **India (DPDP Act 2023, Rules 2025)** | A child is anyone **under 18**. Verifiable parental consent is required before processing a child's data (a tick-box is not enough), with no tracking or targeted ads. Counsel to confirm when the children's obligations commence. |
| **Nepal** | The Children Act 2075 defines a child as under 18. The Individual Privacy Act 2075 requires a guardian's consent to publish, disclose or use the private information of persons under 18. |

## 3. Options

### Option A: 18+ everywhere (adults-only V1)

- **Fit with the product:** strongest. No parental-consent flow is needed in any market. It matches the existing 18+ ad-eligibility rule, and removes the under-18 questions for anonymous accounts.
- **Legal risk:** lowest. It avoids the India and Nepal guardian-consent regimes, the Australian under-16 duty, the EU Art. 8 variation, and most of the UK child-safety duties (if supported by age assurance).
- **Cost:** a smaller audience. A neutral age screen at sign-up is still needed, plus handling for accounts later found to be under 18.
- **Product changes (after approval):** neutral date-of-birth field at sign-up; server-side rejection under 18; policy text "18+"; under-18 reports lead to account closure.

### Option B: 16+ everywhere, with 18+ where local law requires guardian consent

- **Fit:** medium. Basubasa doesn't currently know a user's country, so this needs country determination (a declared country or IP inference), each of which brings new data and accuracy issues.
- **Legal risk:** medium. It satisfies Australia's under-16 rule and the EU's highest default age, but India and Nepal still need 18+ or a consent flow.
- **Cost:** country logic, plus minor protections for ages 16–17.

### Option C: 13+ with minor protections (the current internal floor)

- **Fit:** weak without parental consent. It conflicts with EU states requiring 14–16 for consent-based processing, Australia's under-16 rule, and India and Nepal (under 18).
- **Legal risk:** highest. It would need a verified parental-consent system in several markets, which does not exist.
- **Cost:** building and operating parental consent and age assurance, plus fuller child-safety duties (the UK OSA children's risk assessment and protections).

## 4. Recommendation (for the owner and counsel to confirm)

**Option A: 18+ for the V1 launch.**

It is the only option the current product can enforce truthfully, worldwide, without a parental-consent system. A lower age can be reconsidered later, together with a reviewed age-assurance and parental-consent design.

Even at 18+, the existing minor protections (no ads, no auto-publish, rejection under 13) should stay as defence in depth.

## 5. What changes once a decision is approved (NOT done yet)

| Area | Change | Review needed |
|---|---|---|
| Sign-up | A neutral, open-field date-of-birth entry (no pre-filled or default year, and no hint of the cut-off before entry). The server rejects under-age sign-ups. No account is created and the date of birth isn't kept for rejected attempts (counsel to confirm). | **Backend:** `POST /auth/register` must accept and validate the DOB. That is a source change requiring review and an A01–A12 re-pin. |
| Existing accounts | Ask users with no declared DOB to provide one at next sign-in. | Product decision |
| Age policy | Change `agePolicy.js` admission floor from 13 to the approved age. | Backend review |
| Policies | Replace `[OWNER/LEGAL DECISION REQUIRED: minimum age]` in the Terms, Privacy, Child Safety and sign-up text. | Counsel |
| Under-age reports | Process for closing accounts and deleting data (except legal holds). | Operations |
| Australia, UK | Decide whether additional age assurance beyond self-declaration is needed ("reasonable steps" / "highly effective"). | Counsel |
| Anonymous accounts | Same age rule. Confirm that no minors are allowed on anonymous accounts if a lower age is ever adopted. | Owner + counsel |

## 6. Decision needed

1. **Option A, B or C** (recommended: A, 18+).
2. Whether self-declared date of birth is enough at launch, or additional age assurance is needed for particular markets (Australia, UK).
3. What happens to existing accounts that have no declared date of birth.
