import type { uiEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{ ui: typeof uiEn }>;

export const { useTranslation, Trans } = createTypedTranslation<Texts>();
