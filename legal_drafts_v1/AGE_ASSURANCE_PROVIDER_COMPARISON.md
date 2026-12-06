# Age assurance for public worldwide launch: provider and method comparison (B6)

> **RESEARCH NOTE, 2026-11-07. Not a recommendation to buy. Nothing purchased or integrated.** Pricing comes from public web sources found today. **Several figures come from vendor or competitor marketing** (marked †), so verify every number directly with the vendor before any decision. Availability for a Nepal-based individual operator was **not confirmed** for any vendor; ask at onboarding. Independent legal and privacy review is required before choosing.

## 0. Model (B6 updated 2026-11-07)

The provider is used **only for escalated age challenges** (credible underage reports, regulatory requirements, justified risk signals), **not at signup**. Normal signup stays D33. Pricing per check therefore applies to a small share of accounts, which favours pay-as-you-go plans without monthly minimums.

## 1. Decision context

- **Baseline (D33):** self-declared date of birth, 18+ worldwide, enforced by server and database. It is **sufficient for private/invite-only beta only.**
- **United Kingdom:** Ofcom says self-declaration cannot be "highly effective". Methods it says *can* be highly effective at 18 include photo-ID matching, facial age estimation, open banking, mobile-operator checks, credit-card checks, digital-identity services and email-based age estimation. Where a method has an error margin, a higher "challenge age" must be used.
- **Australia:** age-restricted social media platforms must take "reasonable steps" to keep under-16s off. The method is not prescribed, but government ID may not be the only option offered. Whether Basubasa is in scope is a legal question.
- **Basubasa needs** a provider that returns **only a result** (verified 18+, time, method, level, opaque reference). It must not send documents, face images, a date of birth or names. The integration layer is ready and unwired (`backend/services/ageAssuranceProvider.js`). It rejects over-collection automatically.

## 2. Providers

| Provider | Cost per check | Minimum / commitment | 18+ check | Result-only possible? | Facial age estimation | Document / digital-ID | Privacy model (per vendor) | UK HEAA fit | Australia fit | Integration effort |
|---|---|---|---|---|---|---|---|---|---|---|
| **Didit** | Age estimation **$0.10**; ID document **$0.15**; NFC passport/eID **$0.15** † | Free plan with monthly credit (sources conflict: $10/month credit vs 500 free checks †); pay as you go | Yes | Likely: standalone age-estimation endpoint returns an age result. Confirm what is retained. | Yes; borderline cases can escalate to a document check † | Yes (document, NFC chip) | Vendor claims; verify the retention terms | Methods are on Ofcom's list; the vendor itself says estimation alone may not suffice for the highest-risk categories | Plausible ("reasonable steps", choice of method) | Low: REST API, self-serve |
| **k-ID (Kai / AgeKit+)** | **Free for the first 10,000 users/month, then 2¢ per monthly active user** (Kai SDK, new) | Self-serve, no card | Yes (age categories per jurisdiction) | **Yes by design:** "you get an age signal, not identity"; providers do the checks and k-ID receives results | Yes, **on-device** (no biometric leaves the device; ACCS EAL3 claim) | Through partner providers (Persona, Privately, Veratad) | Strongest minimisation claims of those reviewed; also offers a reusable anonymous "AgeKey" passkey credential | Depends on the underlying method chosen per jurisdiction | Built around per-jurisdiction rules | Low–medium: SDK; aimed at apps and games, so confirm web support |
| **Veriff** | Published self-serve rates are for **ID verification**: $0.80 / $1.39 / $1.89 per check. **Age estimation is quote-only.** | Self-serve monthly minimum $49 / $99 / $209; 50 free trial sessions; capped at 10,000/month | Yes | ID verification returns more than age by default; minimisation needs configuration | Yes (Age Estimation, enterprise) | Yes | Optional paid 2-year retention suggests retention can be limited; verify | Methods on Ofcom's list | Plausible | Medium |
| **Persona** | Not published for age checks; third-party estimates around $1.50 per verification † | **Essential from $250/month, 12-month term**; startup programme by application | Yes | Configurable; confirm | Yes (selfie age estimation) | Yes | Configurable retention; verify | Methods on Ofcom's list | Plausible | Medium |
| **Yoti** | **Quote only.** Industry reporting says basic machine checks are usually well under $1. Old public-sector rates showed portal minimums (£30/month) and integration minimums (£500/month). | Unknown / quote | Yes | Yoti markets age-only results (facial estimation, Digital ID) | Yes (widely used; NIST-tested) | Yes (Digital ID app, documents) | Vendor states images deleted after estimation; verify | Widely used for UK OSA | Used in the Australian trial context | Medium; sales-led |

## 3. Methods: what fits Basubasa

| Method | Privacy | UK (18+) | Australia | Friction | Notes |
|---|---|---|---|---|---|
| Self-declared date of birth (D33) | Best | **Not highly effective** | Probably not "reasonable steps" alone | Lowest | Keep as the baseline and for beta |
| **Facial age estimation (on-device or deleted immediately)** | Good if nothing is retained | Yes, with a challenge age above 18 (e.g. 21–23 per the provider's error margin) | Plausible | Low | The best first-line option for 18+. Needs a fallback for people near the threshold. |
| Digital ID / reusable credential (e.g. AgeKey, a Digital ID app) | Good: age only | Yes ("digital identity services") | Plausible | Low once set up | Coverage varies by country |
| Photo-ID matching (document + selfie) | Weakest; the provider sees the document | Yes | Allowed, but not as the *only* option | Higher | Use only as a fallback, through the provider; never stored by Basubasa |
| Credit card / open banking / mobile operator | Moderate | Yes at 18 | Varies | Medium | Patchy worldwide (weak in Nepal and parts of Asia/Africa) |

## 4. Shortlist to verify (owner + counsel)

1. **k-ID**, for the minimal-signal design and per-jurisdiction orchestration. Confirm web support, Nepal operator eligibility, and the data-processing agreement.
2. **Didit**, for low published per-check cost and a self-serve start. Confirm retention terms and DPA, and get independent accuracy evidence.
3. **Yoti**, as the established UK/Australia reference. Request a quote for a small volume.

**Questions for each vendor:**
- Can we receive *only* {over 18: yes/no, timestamp, method, level, reference}?
- What is retained, where, and for how long?
- Who is the controller or processor?
- Are there sub-processors?
- What are the international transfer mechanisms?
- What is the error rate and recommended challenge age?
- How are appeals and corrections handled when someone is wrongly refused?
- Is there a minimum spend?
- Can a Nepal-based individual operator sign up?

## 5. Privacy requirements carried into any integration

- Never public, never used for ads. Store only the normalised result (`ageAssuranceProvider.normalizeResult`).
- Minimum retention for the result. The provider must delete images and documents. Both to be set in the DPA and the retention table.
- **Correction path:** a user wrongly refused can retry with another method, or request manual review through the privacy contact.
- **Privacy Policy update before activation:** name the provider, its purpose, data categories, retention, transfers and legal basis.
- **Supersedes for new work:** `backend/services/trustedAgeVerifierInterface.js` (unwired). It pre-approves Persona, Veriff and Yoti and requires a full verified date of birth from the provider, which conflicts with this decision. It is left untouched; a reviewer should retire it or align it.

## Sources

- Ofcom: Guidance on highly effective age assurance (April 2025) — https://www.ofcom.org.uk/siteassets/resources/documents/consultations/category-1-10-weeks/statement-age-assurance-and-childrens-access/part-3-guidance-on-highly-effective-age-assurance.pdf
- Ofcom: Age checks to protect children online — https://www.ofcom.org.uk/online-safety/protecting-children/age-checks-to-protect-children-online
- Ofcom: Rapid assessment of highly effective age assurance at 16 — https://www.ofcom.org.uk/online-safety/protecting-children/rapid-assessment-of-highly-effective-age-assurance-at-16
- eSafety: Social media age restrictions — https://www.esafety.gov.au/about-us/industry-regulation/social-media-age-restrictions
- Didit: Age estimation product † — https://didit.me/products/age-estimation/
- Didit: Age estimation docs † — https://docs.didit.me/core-technology/age-estimation/overview
- Didit vs Yoti † — https://didit.me/blog/didit-vs-yoti/
- k-ID: Kai — https://k-id.com/products/kai
- Biometric Update: k-ID launches Kai SDK — https://www.biometricupdate.com/202611/k-id-launches-kai-sdk-to-automate-age-assurance-and-age-adaptive-app-controls
- Veriff: Self-serve plans — https://www.veriff.com/plans/self-serve
- Vendr: Persona pricing — https://www.vendr.com/marketplace/persona
- Signzy: KYC pricing in the US — https://www.signzy.com/blogs/kyc-pricing-us-cost-per-verification
- Start With Identity: Yoti review — https://startwithidentity.com/vendors/identity-verification/yoti/
- Gartner: Yoti age verification reviews — https://www.gartner.com/reviews/product/yoti-age-verification
