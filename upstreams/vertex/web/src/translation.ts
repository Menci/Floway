import type { vertexWebEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{
  upstreamVendors: { vertex: typeof vertexWebEn };
}>;

export const { useTranslation } = createTypedTranslation<Texts>();
