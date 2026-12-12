import { useTranslation as useI18nextTranslation } from 'react-i18next';

import { localeForLanguage } from './languages';

// `i18n.language` rather than `i18n.resolvedLanguage`, which is undefined until
// i18next has initialised and otherwise duplicates the fallback resolution
// `localeForLanguage` already performs.
export const useLocale = (): string => {
  const { i18n } = useI18nextTranslation();
  return localeForLanguage(i18n.language);
};
