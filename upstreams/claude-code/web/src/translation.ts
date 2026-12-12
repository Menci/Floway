import type { claudeCodeEditorLocaleEn } from './locales/en';
import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';
import type { uiEn } from '@floway-dev/web-ui/locales/en';

type Texts = FlattenCatalog<
  typeof upstreamWebLocaleEn
  & { ui: typeof uiEn }
  & {
    upstreams: {
      editor: {
        claudeCode: typeof claudeCodeEditorLocaleEn;
      };
    };
  }
>;

export const { useTranslation } = createTypedTranslation<Texts>();
export type TFunction = ReturnType<typeof useTranslation>['t'];
