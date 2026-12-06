// Legal operator and official contacts (Legal Decision #1). SINGLE place to set them; every legal draft uses the
// {{TOKEN}}s below. All values are null = PENDING: the pages then show a highlighted "pending" placeholder, never an
// invented value. Brand names are NOT the legal operator.
//
// Supports either structure without rewriting the drafts:
//   individual operator: operator = { name: '<individual's legal name>', status: 'individual',
//                                     tradingAs: 'MASARP STUDIO' }
//   registered entity:   operator = { name: '<entity name>', status: 'entity',
//                                     registration: '<number, registry, country>' }
// Do NOT publish a home address. Service/legal address and the DMCA agent need qualified legal advice first
// (see legal_drafts_v1/LEGAL_OPERATOR_AND_CONTACTS.md).

export const SERVICE_BRAND = 'Basubasa';
export const PUBLISHER_BRAND = 'MASARP STUDIO';

type Operator = { name: string; status: 'individual' | 'entity'; tradingAs?: string; registration?: string } | null;

// Owner decision 2026-11-08: individual operator, no company formed, no registration claimed.
export const LEGAL_OPERATOR = { name: 'Samman Lamsal', status: 'individual', tradingAs: 'MASARP STUDIO' } as Operator;

// RC: role addresses (owner 2026-11-08). DEPLOY GATE: each must be verified to reach the operator inbox first.
export const LEGAL_CONTACTS: Record<'legal' | 'privacy' | 'copyright' | 'appeals' | 'safety', string | null> = {
  legal: 'legal@basubasa.com',      // legal notices, authorities, trademark/IP other than copyright
  privacy: 'privacy@basubasa.com',    // privacy and data-rights requests
  copyright: 'copyright@basubasa.com',  // copyright notices, counter-notices, takedowns
  appeals: 'appeals@basubasa.com',    // appeals fallback for people who can't sign in (in-app: Settings -> Decisions)
  safety: 'safety@basubasa.com',     // safety/abuse and child-safety reports (may share the appeals mailbox: owner decision)
};

export const SERVICE_ADDRESS = 'Not published. We provide a postal address for legal process on request to legal@basubasa.com.' as string | null; // owner 2026-11-08 (no-lawyer plan 15): never a home address
export const DMCA_AGENT = 'Not designated. Send copyright notices to copyright@basubasa.com.' as string | null; // register before media launches (plan 15)

function operatorText(o: NonNullable<Operator>) {
  if (o.status === 'individual') return `${o.name}, an individual${o.tradingAs ? ` trading as ${o.tradingAs}` : ''}`;
  return `${o.name}${o.registration ? ` (${o.registration})` : ''}`;
}

/** Token → configured value, or null when still pending. */
export const LEGAL_TOKENS: Record<string, { value: string | null; pending: string }> = {
  LEGAL_OPERATOR: { value: LEGAL_OPERATOR ? operatorText(LEGAL_OPERATOR) : null, pending: 'Legal operator: name and status pending legal decision' },
  CONTACT_LEGAL: { value: LEGAL_CONTACTS.legal, pending: 'Legal contact email: pending' },
  CONTACT_PRIVACY: { value: LEGAL_CONTACTS.privacy, pending: 'Privacy & data-rights email: pending' },
  CONTACT_COPYRIGHT: { value: LEGAL_CONTACTS.copyright, pending: 'Copyright/takedown email: pending' },
  CONTACT_APPEALS: { value: LEGAL_CONTACTS.appeals, pending: 'Appeals/moderation email: pending' },
  CONTACT_SAFETY: { value: LEGAL_CONTACTS.safety, pending: 'Safety contact email: pending' },
  SERVICE_ADDRESS: { value: SERVICE_ADDRESS, pending: 'Service/legal address: pending legal advice' },
  DMCA_AGENT: { value: DMCA_AGENT, pending: 'DMCA designated agent: not registered' },
};
