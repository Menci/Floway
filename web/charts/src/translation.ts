import type { chartsSeriesEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{ monitoring: { charts: { series: typeof chartsSeriesEn } } }>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
