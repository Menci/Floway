import type { uiCommonEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{ common: typeof uiCommonEn }>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
