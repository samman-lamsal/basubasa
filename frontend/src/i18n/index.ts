// App-screen translations. English source text is the key (t('Log in')); a missing translation falls back to English,
// so nothing can ever show a blank. Only the chosen language's file is downloaded. Changing language reloads the page so
// every screen (including module-level labels) is rebuilt in the new language. The choice is kept on this device only
// (local storage key bb.lang, listed in the Cookie and Consent Policy). User posts are never translated.
export const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'हिन्दी' },
  { code: 'ms', label: 'Bahasa Melayu' },
  { code: 'fil', label: 'Filipino' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'zh', label: '简体中文' },
  { code: 'fr', label: 'Français' },
] as const;
export type Lang = typeof LANGS[number]['code'];

const KEY = 'bb.lang';
const CODES = LANGS.map(l => l.code) as readonly string[];

function detect(): Lang {
  try { const saved = localStorage.getItem(KEY); if (saved && CODES.includes(saved)) return saved as Lang; } catch { /* storage blocked */ }
  const prefs = (typeof navigator !== 'undefined' ? navigator.languages ?? [navigator.language] : []) as readonly string[];
  for (const p of prefs) {
    const base = (p || '').toLowerCase().split('-')[0];
    if (base === 'tl' || base === 'fil') return 'fil';
    if (CODES.includes(base)) return base as Lang;
  }
  return 'en';
}

let current: Lang = detect();
let dict: Record<string, string> = {};

const loaders: Record<Exclude<Lang, 'en'>, () => Promise<{ default: Record<string, string> }>> = {
  hi: () => import('./locales/hi.json'), ms: () => import('./locales/ms.json'), fil: () => import('./locales/fil.json'),
  ja: () => import('./locales/ja.json'), ko: () => import('./locales/ko.json'), zh: () => import('./locales/zh.json'),
  fr: () => import('./locales/fr.json'),
};

/** Load the chosen language before the app renders (English needs nothing). Falls back to English on any failure. */
export async function initI18n() {
  if (current !== 'en') {
    try { dict = (await loaders[current]()).default; } catch { current = 'en'; dict = {}; }
  }
  document.documentElement.lang = current === 'zh' ? 'zh-Hans' : current;
}

export const lang = () => current;
/** BCP-47 locale for Intl date/number formatting. */
export const locale = () => ({ en: 'en', hi: 'hi-IN', ms: 'ms-MY', fil: 'fil-PH', ja: 'ja-JP', ko: 'ko-KR', zh: 'zh-CN', fr: 'fr-CA' } as const)[current];

export function setLang(l: Lang) {
  if (l === current) return;
  try { localStorage.setItem(KEY, l); } catch { /* storage blocked: applies to this visit only */ }
  window.location.reload();
}

/** Translate English source text; {name} placeholders are filled from vars. */
export function t(text: string, vars?: Record<string, string | number>): string {
  let out = dict[text] || text;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v));
  return out;
}
