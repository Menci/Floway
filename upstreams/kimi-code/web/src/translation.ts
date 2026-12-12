import type { kimiCodeEditorLocaleEn } from './locales/en';
import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<
  typeof upstreamWebLocaleEn & {
    upstreams: {
      editor: {
        kimiCode: typeof kimiCodeEditorLocaleEn;
      };
    };
  }
>;

export const { useTranslation } = createTypedTranslation<Texts>();
