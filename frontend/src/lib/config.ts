// Release-gated frontend switches. All default OFF and must only be turned on after the matching backend gate is approved.
// MEDIA_UPLOADS: photo/avatar uploads (needs D31 + media directories + scanner + independent media review approved).
export const MEDIA_UPLOADS_ENABLED = import.meta.env.VITE_MEDIA_UPLOADS_ENABLED === 'true';
// AGE_CHALLENGE: the "Account may belong to someone under 18" report reason. Only after the D34 age-challenge workflow
// is approved AND moderators have an operational path to resolve it; never expose a report type with no handling path.
export const AGE_CHALLENGE_ENABLED = import.meta.env.VITE_AGE_CHALLENGE_ENABLED === 'true';
// ADS: Google AdSense. Requires Google site approval, a published ad/consent policy, a certified CMP for EEA/UK users,
// and the user's 'third_party_sharing' consent. Without all of these, no ad script is ever loaded.
// T-1: Cloudflare Turnstile site key (public by design). Empty = no widget (local development only).
export const TURNSTILE_SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined) ?? '';
export const ADS_ENABLED = import.meta.env.VITE_ADS_ENABLED === 'true';
export const ADSENSE_CLIENT = (import.meta.env.VITE_ADSENSE_CLIENT as string | undefined) ?? '';
export const ADSENSE_FEED_SLOT = (import.meta.env.VITE_ADSENSE_FEED_SLOT as string | undefined) ?? '';
