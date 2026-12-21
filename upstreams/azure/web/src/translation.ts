import type { azureWebEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{
  upstreamVendors: { azure: typeof azureWebEn };
}>;

export const { useTranslation } = createTypedTranslation<Texts>();
