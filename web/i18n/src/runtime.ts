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

type I18nExtensionOptions = Pick<InitI18nOptions, 'postProcessor' | 'postProcessNames' | 'bindI18nStore'>;

let activeLocaleLoader: LocaleLoader | null = null;
const loaded = new Set<SupportedLanguage>();
const inFlight = new Map<SupportedLanguage, Promise<void>>();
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

const buildInitExtensions = (options?: I18nExtensionOptions) => ({
  ...(options?.postProcessNames && options.postProcessNames.length > 0
    ? {
        postProcess: options.postProcessNames,
        postProcessPassResolved: true,
      }
    : {}),
  ...(options?.bindI18nStore
    ? {
        react: {
          bindI18n: 'languageChanged',
          bindI18nStore: options.bindI18nStore,
        },
      }
    : {}),
});

// Translation data is the larger part of what the dashboard has to load before
// it can paint, and half of that again is a language the visitor is not
// reading, so each locale is fetched on its own.
//
// `initI18n` initializes i18next synchronously with `shellResources` so the
// root module has no top-level `await` blocking hydration or child-route chunk
// discovery, and starts fetching the visitor's locale immediately in parallel.
// `root.tsx`'s `clientLoader` awaits the returned promise alongside initial
// boot fetches, keeping `<HydrateFallback>` on screen until the full catalog
// arrives so no route ever renders against missing keys.
//
// Hydration is the one render that cannot be in the visitor's language: it has
// to reproduce index.html, which was prerendered in the default language. So
// the active language starts as the default with only ./shell's strings behind
// it, while `fallbackLng` names the language the visitor will read -- the
// browser language, until a signed-in account's stored preference replaces it.
export const initI18n = (options: InitI18nOptions): Promise<typeof i18n> => {
  activeLocaleLoader = options.loadLocale;
  const language = browserLanguage();
  loaded.clear();
  inFlight.clear();

  const instance = i18n.use(numberFormatter).use(initReactI18next);
  if (options.postProcessor) {
    instance.use(options.postProcessor);
  }

  void instance.init({
    resources: {
      [defaultLanguage]: structuredClone(shellResources),
    },
    lng: defaultLanguage,
    fallbackLng: language,
    supportedLngs: [...supportedLanguages],
    // Disable inline `ns:key` parsing so colons in namespaced plugin keys
    // never split into accidental namespaces; namespaces are passed explicitly.
    nsSeparator: false,
    interpolation: {
      escapeValue: false,
      alwaysFormat: true,
    },
    ...buildInitExtensions(options),
  });

  attachLanguageListener();

  if (typeof window === 'undefined') {
    return Promise.resolve(i18n);
  }
  return ensureLocaleLoaded(language).then(() => i18n);
};

export const initTestI18n = (
  resources: Record<SupportedLanguage, Resource[string]>,
  options?: I18nExtensionOptions,
): typeof i18n => {
  activeLocaleLoader = language => Promise.resolve(resources[language]);
  loaded.clear();
  inFlight.clear();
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
    nsSeparator: false,
    interpolation: {
      escapeValue: false,
      alwaysFormat: true,
    },
    ...buildInitExtensions(options),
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
  const pending = inFlight.get(next);
  if (pending) return await pending;
  const load = (async () => {
    const bundle = await requireLocaleLoader()(next);
    // `overwrite: false` preserves any UI text editor overrides already
    // applied to this language while filling in all untouched keys.
    i18n.addResourceBundle(next, 'translation', structuredClone(bundle.translation), true, false);
    loaded.add(next);
  })();
  inFlight.set(next, load);
  try {
    await load;
  } finally {
    inFlight.delete(next);
  }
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
