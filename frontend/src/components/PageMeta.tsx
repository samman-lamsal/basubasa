import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { t } from '../i18n';
import { LEGAL_DOCS } from '../pages/LegalPages';

/** Per-page <title>, canonical URL and robots tag for search engines (the app is one HTML file, so these are set here).
 *  Only public information pages are indexable (the same pages as public/sitemap.xml). Everything else, including
 *  user content (posts, profiles, the anonymous space, reels, explore) and account pages, is noindex: the policies
 *  do not promise search indexing of user content, so it stays out of search unless that is decided and disclosed. */
const ORIGIN = 'https://basubasa.com';
const HOME_TITLE = 'Basubasa: real people, real stories';

function indexableTitle(path: string): string | null {
  if (path === '/') return HOME_TITLE;
  const doc = LEGAL_DOCS.find(d => d.path === path);
  if (doc) return doc.title;
  if (path === '/legal') return t("Terms, privacy & community guidelines");
  if (path === '/register') return t("Join Basubasa");
  if (path === '/login') return t("Log in");
  if (path === '/report-illegal-content') return t("Report illegal content");
  return null;
}

function head(selector: string, create: () => HTMLElement): HTMLElement {
  let el = document.head.querySelector<HTMLElement>(selector);
  if (!el) { el = create(); document.head.appendChild(el); }
  return el;
}

export function PageMeta() {
  const { pathname } = useLocation();
  useEffect(() => {
    const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/';
    const title = indexableTitle(path);
    document.title = title === null ? 'Basubasa' : title.includes('Basubasa') ? title : `${title} · Basubasa`;
    const canonical = head('link[rel="canonical"]', () => Object.assign(document.createElement('link'), { rel: 'canonical' }));
    canonical.setAttribute('href', ORIGIN + path);
    const robots = head('meta[name="robots"]', () => Object.assign(document.createElement('meta'), { name: 'robots' }));
    robots.setAttribute('content', title === null ? 'noindex, follow' : 'index, follow');
  }, [pathname]);
  return null;
}
