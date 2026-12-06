import { locale, t } from '../i18n';

// Dates follow the chosen app language (Intl), created lazily so the language is known.
let rtf: Intl.RelativeTimeFormat | null = null;
const fmt = () => (rtf ??= new Intl.RelativeTimeFormat(locale(), { numeric: 'auto', style: 'short' }));
const steps: [Intl.RelativeTimeFormatUnit, number][] = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];

export function ago(iso: string | null | undefined): string {
  if (!iso) return '';
  const s = (Date.parse(iso) - Date.now()) / 1000;
  for (const [unit, sec] of steps) if (Math.abs(s) >= sec) return fmt().format(Math.round(s / sec), unit);
  return t('now');
}

export function compact(n: number | string | null | undefined): string {
  const v = Number(n ?? 0);
  return new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 }).format(v);
}
