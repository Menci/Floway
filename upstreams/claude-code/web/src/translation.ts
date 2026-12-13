import type { claudeCodeWebEn } from './locales/en';
import type { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';
import type { uiEn } from '@floway-dev/web-ui/locales/en';

type Texts = FlattenCatalog<{
  ui: typeof uiEn;
  upstreamWeb: typeof upstreamWebEn;
  upstreamVendors: {
    'claude-code': typeof claudeCodeWebEn;
  };
}>;

export const { useTranslation } = createTypedTranslation<Texts>();
export type TFunction = ReturnType<typeof useTranslation>['t'];
