import type { ollamaEditorLocaleEn, ollamaSummaryLocaleEn } from './locales/en';
import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<
  typeof upstreamWebLocaleEn & {
    upstreams: {
      summary: typeof ollamaSummaryLocaleEn;
      editor: {
        ollama: typeof ollamaEditorLocaleEn;
      };
    };
  }
>;

export const { useTranslation } = createTypedTranslation<Texts>();
