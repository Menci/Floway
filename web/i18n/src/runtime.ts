import i18n, { type PostProcessorModule, type Resource } from 'i18next';
import { initReactI18next } from 'react-i18next';

import {
  browserLanguage,
  defaultLanguage,
  htmlLanguageFor,
  supportedLanguages,
  type SupportedLanguage,
} from './languages';
import { numberFormatter } from './number-format';
import { shellResources } from './shell';

export type LocaleLoader = (language: SupportedLanguage) => Promise<Resource[string]>;

export interface InitI18nOptions {
  loadLocale: LocaleLoader;
  postProcessor?: PostProcessorModule;
  postProcessNames?: string[];
  bindI18nStore?: string;
}

let activeLocaleLoader: LocaleLoader | null = null;
const loaded = new Set<SupportedLanguage>();
let languageListenerAttached = false;

const requireLocaleLoader = (): LocaleLoader => {
  if (activeLocaleLoader === null) {
    throw new Error('i18n locale loader has not been initialized. Call initI18n before loading locales.');
  }
  return activeLocaleLoader;
};

const attachLanguageListener = (): void => {
  if (languageListenerAttached) return;
  languageListenerAttached = true;
  i18n.on('languageChanged', language => {
    if (typeof window !== 'undefined') {
      window.document.documentElement.lang = htmlLanguageFor(language);
    }
  });
};

// Translation data is the larger part of what the dashboard has to load before
// it can paint, and half of that again is a language the visitor is not
// reading, so each locale is fetched on its own. That makes the strings
// asynchronous, and the caller awaits this rather than handing out a promise:
// everything that renders reaches i18next through here, so React cannot mount
// -- and the prerendered boot screen cannot be replaced -- before the bundle is
// in hand, and no render can meet a missing key.
//
// Hydration is the one render that cannot be in the visitor's language: it has
// to reproduce index.html, which was prerendered in the default language. So
// the active language starts as the default with only ./shell's strings behind
// it, while `fallbackLng` names the language the visitor will read -- the
// browser language, until a signed-in account's stored preference replaces it --
// and carries the bundle loaded here. Every key outside the shell resolves
// through that fallback, which puts whatever renders between hydration and
// LanguageSync in the visitor's language rather than briefly in English.
export const initI18n = async (options: InitI18nOptions): Promise<typeof i18n> => {
  activeLocaleLoader = options.loadLocale;
  const language = browserLanguage();
  loaded.clear();
  loaded.add(language);

  const instance = i18n.use(numberFormatter).use(initReactI18next);
  if (options.postProcessor) {
    instance.use(options.postProcessor);
  }

  const initialBundle = await options.loadLocale(language);

  void instance.init({
    resources: {
      [defaultLanguage]: structuredClone(shellResources),
      [language]: structuredClone(initialBundle),
    },
    lng: defaultLanguage,
    fallbackLng: language,
    supportedLngs: [...supportedLanguages],
    interpolation: {
      escapeValue: false,
      alwaysFormat: true,
    },
    ...(options.postProcessNames && options.postProcessNames.length > 0
      ? {
          postProcess: options.postProcessNames,
          postProcessPassResolved: true,
        }
      : {}),
    ...((options.postProcessNames && options.postProcessNames.length > 0) || options.bindI18nStore
      ? {
          react: {
            bindI18n: 'languageChanged',
            ...(options.bindI18nStore ? { bindI18nStore: options.bindI18nStore } : {}),
          },
        }
      : {}),
  });

  attachLanguageListener();
  return i18n;
};

export const initTestI18n = (
  resources: Record<SupportedLanguage, Resource[string]>,
  options?: { postProcessor?: PostProcessorModule; postProcessNames?: string[]; bindI18nStore?: string },
): typeof i18n => {
  activeLocaleLoader = language => Promise.resolve(resources[language]);
  loaded.clear();
  loaded.add(defaultLanguage);

  const instance = i18n.use(numberFormatter).use(initReactI18next);
  if (options?.postProcessor) {
    instance.use(options.postProcessor);
  }

  void instance.init({
    resources: {
      [defaultLanguage]: structuredClone(resources[defaultLanguage]),
    },
    lng: defaultLanguage,
    fallbackLng: defaultLanguage,
    supportedLngs: [...supportedLanguages],
    interpolation: {
      escapeValue: false,
      alwaysFormat: true,
    },
    ...(options?.postProcessNames && options.postProcessNames.length > 0
      ? {
          postProcess: options.postProcessNames,
          postProcessPassResolved: true,
        }
      : {}),
    ...((options?.postProcessNames && options.postProcessNames.length > 0) || options?.bindI18nStore
      ? {
          react: {
            bindI18n: 'languageChanged',
            ...(options?.bindI18nStore ? { bindI18nStore: options.bindI18nStore } : {}),
          },
        }
      : {}),
  });

  attachLanguageListener();
  return i18n;
};

export const loadLocaleResource = (language: SupportedLanguage): Promise<Resource[string]> =>
  requireLocaleLoader()(language);

// Tracks completed full-bundle loads separately. When the browser language
// differs from `defaultLanguage`, the default language starts with only
// `shellResources`, so `i18n.hasResourceBundle` reports true before the full
// catalog has been fetched.
export const ensureLocaleLoaded = async (next: SupportedLanguage): Promise<void> => {
  if (loaded.has(next)) return;
  const bundle = await requireLocaleLoader()(next);
  // `overwrite: false` preserves any UI text editor overrides already
  // applied to this language while filling in all untouched keys.
  i18n.addResourceBundle(next, 'translation', structuredClone(bundle.translation), true, false);
  loaded.add(next);
};

// The way the app changes language. A bare `changeLanguage` would reach a
// language whose bundle was never fetched, and the default language is present
// from boot carrying the shell's strings alone. Persisting the choice is the
// caller's job: boot sync and tests also call this, and neither is an explicit
// in-page choice.
export const setLanguage = async (next: SupportedLanguage): Promise<void> => {
  await ensureLocaleLoaded(next);
  await i18n.changeLanguage(next);
};

export const refreshTranslations = (): void => {
  i18n.addResources(i18n.language, 'translation', {});
};

export { i18n };
