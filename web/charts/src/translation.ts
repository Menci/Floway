import type { chartsEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{ charts: typeof chartsEn }>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
