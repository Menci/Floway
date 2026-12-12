import {
  createTypedTranslation,
  type CatalogTFunction,
  type CatalogTranslationKey,
  type FlattenCatalog,
} from '@floway-dev/web-i18n';

type Translation = typeof import('./locales/en').default['translation'];
type Texts = FlattenCatalog<Translation>;

export type TranslationKey = CatalogTranslationKey<Texts>;
export type TFunction = CatalogTFunction<Texts>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
