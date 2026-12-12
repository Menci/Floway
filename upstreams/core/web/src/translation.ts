import type { upstreamWebLocaleEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';
import type { uiCommonEn } from '@floway-dev/web-ui/locales/en';

type Texts = FlattenCatalog<typeof upstreamWebLocaleEn & { common: typeof uiCommonEn }>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
