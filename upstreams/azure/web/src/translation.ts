import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<typeof upstreamWebLocaleEn>;

export const { useTranslation } = createTypedTranslation<Texts>();
