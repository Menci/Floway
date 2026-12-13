import type { upstreamWebEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{ upstreamWeb: typeof upstreamWebEn }>;

export const { useTranslation } = createTypedTranslation<Texts>();
