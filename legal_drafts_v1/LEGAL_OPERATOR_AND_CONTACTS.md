# Legal Decision #1: legal operator and official contact structure

> **REVIEW DRAFT. Not legally approved.** Prepared 2026-11-07. No company registration, address or person has been invented. All values below are pending until the owner provides them and qualified counsel confirms the structure.

## 1. Brand names vs legal operator

| Term | Meaning | Status |
|---|---|---|
| **Basubasa** | Name of the service (the social platform) | Brand name. Not a legal person. |
| **MASARP STUDIO** | Brand the service is published under | Brand name. **Not a registered entity** unless and until one is formed. |
| **Legal operator** (`{{LEGAL_OPERATOR}}`) | The person or entity legally responsible: party to the Terms, data controller, recipient of legal notices | **Pending** |

The drafts never use a brand name as if it were the legal operator. "We" and "us" in the Terms and Privacy Policy are defined as the legal operator.

## 2. Two supported structures (the drafts work for both unchanged)

**Option A: individual operator (possible now).**
- Value: "<individual's legal name>, an individual trading as MASARP STUDIO".
- Counsel to confirm:
  - whether trading under a brand name requires local registration (for example, a sole-proprietorship or trade-name registration where the operator lives);
  - personal liability implications;
  - how the operator's identity must be disclosed without publishing a home address.

**Option B: registered legal entity (if formed before launch).**
- Value: "<entity name> (<registration number, registry, country>)".
- If the entity is formed after content is already published, the operator change needs notice to users and an update to the Terms and Privacy Policy (a change of controller).

**How to switch:** set `LEGAL_OPERATOR` in `frontend/src/lib/legalOperator.ts`. Every page updates from that one place.

## 3. Contact structure

| Token | Purpose | Notes |
|---|---|---|
| `{{CONTACT_LEGAL}}` | Legal notices, authorities and law enforcement, trademark and other IP | |
| `{{CONTACT_PRIVACY}}` | Privacy and data-rights requests, privacy complaints | GDPR-style laws expect a reachable controller contact. |
| `{{CONTACT_COPYRIGHT}}` | Copyright notices, counter-notices, takedowns | Used even without DMCA registration. |
| `{{CONTACT_APPEALS}}` | Appeals of moderation decisions | Fallback channel for people who can't sign in, and for reporters. The in-app route is Settings → Decisions about my content → Ask for a review (since 2026-11-15). |
| `{{CONTACT_SAFETY}}` | Safety, abuse and child-safety reports | Not one of the requested placeholders, but already used by the drafts. It may share a mailbox with appeals (owner decision). |
| `{{SERVICE_ADDRESS}}` | Service/legal address | **Pending legal advice. Never a home address.** |
| `{{DMCA_AGENT}}` | US DMCA designated agent | Pending registration, if pursued. |

**Recommendations:**
- Use role-based mailboxes on a domain you control (for example `legal@`, `privacy@`, `copyright@`, `appeals@`, `safety@`), not a personal inbox, so they can be handed over or routed later.
- Each mailbox needs a named person responsible for answering it and a documented response routine.
- The same values should also be published through the existing `GET /api/privacy/legal/contacts` endpoint, which is currently empty.

## 4. Address and public-contact requirements: for qualified legal review

**No address will be published until counsel advises.** Questions for counsel:
1. **Privacy laws.** Does the applicable law (e.g. GDPR Art. 13(1)(a), Nepal's Individual Privacy Act) require a postal address for the controller, or is an email contact sufficient?
2. **EU e-commerce and DSA.** If the service is offered to EU users, does an information-society-service disclosure require a geographic address? Does the DSA require electronic points of contact (Arts. 11–12) and a legal representative (Art. 13) for a provider without an EU establishment?
3. **DMCA agent.** Registration requires the agent's name, address, phone and email, and the same details must be posted on the site. Can a registered-agent service or another non-residential address be used?
4. **UK.** Are a UK representative (UK GDPR Art. 27) or Online Safety Act contact details needed if serving UK users?
5. **India.** Is a grievance officer with published contact details needed if serving users in India (IT Rules 2021)?
6. **Non-residential options.** Which non-residential options are acceptable in each case: a registered-agent service, a virtual office, or a lawyer's address for service?

## 5. DMCA designated agent

- **Status:** not registered. The Copyright Policy states this and makes no safe-harbour claim.
- **If pursued:**
  1. register electronically with the US Copyright Office;
  2. post the same agent details in the Copyright Policy;
  3. diarise the 3-year renewal;
  4. adopt a repeat-infringer threshold (see `LEGAL_OWNER_DECISIONS.md` F2).

## 6. What the owner needs to provide

1. Option A or B, and the operator's legal name (or the entity details).
2. Mailboxes for the five contact roles, and who answers each.
3. A decision on pursuing DMCA registration.
4. Counsel's answers to section 4 before any address is published.
