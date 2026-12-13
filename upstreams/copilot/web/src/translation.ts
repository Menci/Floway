import type { copilotWebEn } from './locales/en';
import type { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{
  upstreamWeb: typeof upstreamWebEn;
  upstreamVendors: {
    copilot: typeof copilotWebEn;
  };
}>;

export const { useTranslation } = createTypedTranslation<Texts>();
