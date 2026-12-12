import type { chatgptEditorLocaleEn, chatgptSignalsLocaleEn } from './locales/en';
import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';
import type { uiCommonEn } from '@floway-dev/web-ui/locales/en';

type Texts = FlattenCatalog<
  typeof upstreamWebLocaleEn
  & { common: typeof uiCommonEn }
  & {
    upstreams: {
      signals: typeof chatgptSignalsLocaleEn;
      editor: {
        chatgpt: typeof chatgptEditorLocaleEn;
      };
    };
  }
>;

export const { useTranslation } = createTypedTranslation<Texts>();
