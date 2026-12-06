import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { privacy } from '../api/endpoints';
import { useAuth } from '../auth/AuthContext';
import { ADS_ENABLED, ADSENSE_CLIENT, ADSENSE_FEED_SLOT } from '../lib/config';
import { t } from '../i18n';

/** Google AdSense placement (owner decision 2026-11-15: ads for everyone who can see the public feed, like other social
 *  sites). Renders NOTHING (and never loads Google's script) unless ads are enabled by release config with a publisher id
 *  and slot. Then:
 *  - logged-out visitors and signed-in users get NON-PERSONALISED ads (requestNonPersonalizedAds=1: no profiling);
 *  - a signed-in user who turned on "Personalised ads" (consent 'third_party_sharing' granted) gets personalised ads;
 *  - never next to anonymous-author content, never for a signed-in account that is not 18+ eligible (D33).
 *  Legal, child-safety and notice pages have no feed, so no ad slot. Ads are labelled "Sponsored". */
export function AdSlot({ besideAnonymous }: { besideAnonymous?: boolean }) {
  const { account } = useAuth();
  const active = ADS_ENABLED && !!ADSENSE_CLIENT && !!ADSENSE_FEED_SLOT && !besideAnonymous && (!account || account.ageStatus === 'eligible');
  const consent = useQuery({ queryKey: ['consents'], queryFn: privacy.consents, enabled: active && !!account, staleTime: 300_000 });
  const personalised = !!account && !!(consent.data as { consents?: { purpose: string; action: string }[] } | undefined)?.consents
    ?.some(c => c.purpose === 'third_party_sharing' && c.action === 'granted');
  const ready = active && (!account || consent.isSuccess);
  const ref = useRef<HTMLModElement>(null);
  useEffect(() => {
    if (!ready) return;
    const w = window as unknown as { adsbygoogle: unknown[] & { requestNonPersonalizedAds?: number } };
    w.adsbygoogle ||= [] as unknown as typeof w.adsbygoogle;
    w.adsbygoogle.requestNonPersonalizedAds = personalised ? 0 : 1; // must be set before the request
    if (!document.querySelector('script[data-bb-adsense]')) {
      const s = document.createElement('script');
      s.async = true; s.crossOrigin = 'anonymous'; s.dataset.bbAdsense = '1';
      s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(ADSENSE_CLIENT)}`;
      document.head.appendChild(s);
    }
    try { w.adsbygoogle.push({}); } catch { /* blocked */ }
  }, [ready, personalised]);
  if (!ready) return null;
  return (
    <aside className="card post" aria-label={t("Sponsored")}>
      <div className="tiny muted" style={{ marginBottom: 6, fontWeight: 700 }}>{t("Sponsored")}</div>
      <ins ref={ref} className="adsbygoogle" style={{ display: 'block' }} data-ad-client={ADSENSE_CLIENT} data-ad-slot={ADSENSE_FEED_SLOT} data-ad-format="fluid" data-ad-layout-key="-fb+5w+4e-db+86" />
    </aside>
  );
}
