import { EN_MESSAGES, type I18nKey, type LocaleMessages } from './en.ts';
import { LOCALES_GROUP_1 } from './locales/group1.ts';
import { LOCALES_GROUP_2 } from './locales/group2.ts';
import { LOCALES_GROUP_3 } from './locales/group3.ts';
import { LOCALES_GROUP_4 } from './locales/group4.ts';
import { LOCALES_GROUP_5 } from './locales/group5.ts';
import { LOCALES_GROUP_6 } from './locales/group6.ts';

export type { I18nKey, LocaleMessages };

export const SUPPORTED_LOCALES = [
  'en',
  'fr',
  'de',
  'it',
  'zh-CN',
  'zh-TW',
  'vi',
  'ko',
  'ja',
  'pt-BR',
  'es',
  'ru',
  'id',
  'th',
  'tr',
  'hi',
  'es-419',
  'bn',
  'pl',
  'nl',
  'fil',
  'uk',
  'ms',
  'ro',
  'sv',
  'si',
  'cs',
  'fi',
  'uz',
  'kk',
] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const LOCALE_NATIVE_NAMES: Record<SupportedLocale, string> = {
  en: 'English',
  fr: 'Français',
  de: 'Deutsch',
  it: 'Italiano',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  vi: 'Tiếng Việt',
  ko: '한국어',
  ja: '日本語',
  'pt-BR': 'Português (Brasil)',
  es: 'Español',
  ru: 'Русский',
  id: 'Indonesia',
  th: 'ไทย',
  tr: 'Türkçe',
  hi: 'हिन्दी',
  'es-419': 'Español latinoamericano',
  bn: 'বাংলা',
  pl: 'Polski',
  nl: 'Nederlands',
  fil: 'Filipino',
  uk: 'Українська',
  ms: 'Melayu',
  ro: 'Română',
  sv: 'Svenska',
  si: 'සිංහල',
  cs: 'Čeština',
  fi: 'Suomi',
  uz: 'Oʻzbek',
  kk: 'Қазақ тілі',
};

const CATALOGS: Record<SupportedLocale, LocaleMessages> = {
  en: EN_MESSAGES,
  ...LOCALES_GROUP_1,
  ...LOCALES_GROUP_2,
  ...LOCALES_GROUP_3,
  ...LOCALES_GROUP_4,
  ...LOCALES_GROUP_5,
  ...LOCALES_GROUP_6,
};

const LATAM_ES_REGIONS = new Set([
  '419',
  'ar',
  'bo',
  'cl',
  'co',
  'cr',
  'cu',
  'do',
  'ec',
  'gt',
  'hn',
  'mx',
  'ni',
  'pa',
  'pe',
  'pr',
  'py',
  'sv',
  'us',
  'uy',
  've',
]);

const TRADITIONAL_ZH_SUBTAGS = new Set(['hant', 'tw', 'hk', 'mo']);

export function resolveLocale(raw?: string | null): SupportedLocale {
  if (!raw || typeof raw !== 'string') return 'en';
  const normalized = raw.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized || normalized === 'system' || normalized === 'default') return 'en';

  const parts = normalized.split('-').filter(Boolean);
  const lang = parts[0] || '';
  const rest = parts.slice(1);

  if (lang === 'zh') {
    if (rest.some((sub) => TRADITIONAL_ZH_SUBTAGS.has(sub))) return 'zh-TW';
    return 'zh-CN';
  }
  if (lang === 'es') {
    if (rest.some((sub) => LATAM_ES_REGIONS.has(sub))) return 'es-419';
    return 'es';
  }
  if (lang === 'pt') return 'pt-BR';
  if (lang === 'fil' || lang === 'tl') return 'fil';
  if (lang === 'id' || lang === 'in') return 'id';

  const direct = SUPPORTED_LOCALES.find((loc) => loc.toLowerCase() === lang);
  return direct ?? 'en';
}

let currentLocale: SupportedLocale = resolveLocale(
  typeof navigator !== 'undefined' ? navigator.language || navigator.languages?.[0] : 'en',
);

export function getLocale(): SupportedLocale {
  return currentLocale;
}

export function setLocale(raw?: string | null): boolean {
  const next = resolveLocale(raw);
  const changed = next !== currentLocale;
  currentLocale = next;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = next;
  }
  return changed;
}

export function t(key: I18nKey, params?: Record<string, string | number>): string {
  const table = CATALOGS[currentLocale] ?? EN_MESSAGES;
  let text = table[key] ?? EN_MESSAGES[key] ?? key;
  if (params) {
    text = text.replace(/\{(\w+)\}/g, (full, name: string) => {
      const val = params[name];
      return val === undefined ? full : String(val);
    });
  }
  return text;
}

export function applyStaticI18n(root: ParentNode = document): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = currentLocale;
  }
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    const key = node.dataset.i18n as I18nKey | undefined;
    if (key) node.textContent = t(key);
  });
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-i18n-placeholder]').forEach((node) => {
    const key = node.dataset.i18nPlaceholder as I18nKey | undefined;
    if (key) node.placeholder = t(key);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((node) => {
    const key = node.dataset.i18nTitle as I18nKey | undefined;
    if (key) node.title = t(key);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-aria-label]').forEach((node) => {
    const key = node.dataset.i18nAriaLabel as I18nKey | undefined;
    if (key) node.setAttribute('aria-label', t(key));
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-tooltip]').forEach((node) => {
    const key = node.dataset.i18nTooltip as I18nKey | undefined;
    if (key) node.dataset.tooltip = t(key);
  });
}

let cachedRtfLocale = '';
let cachedRtf: Intl.RelativeTimeFormat | null = null;

function getRelativeTimeFormatter(locale: SupportedLocale): Intl.RelativeTimeFormat | null {
  if (typeof Intl === 'undefined' || typeof Intl.RelativeTimeFormat !== 'function') return null;
  if (cachedRtfLocale === locale && cachedRtf) return cachedRtf;
  try {
    cachedRtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
    cachedRtfLocale = locale;
    return cachedRtf;
  } catch {
    return null;
  }
}

export function formatRelativeTimeLocalized(tsMs?: number | null): string {
  if (!tsMs) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 45) return t('time.just_now');
  const rtf = getRelativeTimeFormatter(currentLocale);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return rtf ? rtf.format(-diffMin, 'minute') : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return rtf ? rtf.format(-diffHr, 'hour') : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return rtf ? rtf.format(-diffDay, 'day') : `${diffDay}d ago`;
}
