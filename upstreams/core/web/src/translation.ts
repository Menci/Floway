import type { upstreamWebLocaleEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<typeof upstreamWebLocaleEn>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
