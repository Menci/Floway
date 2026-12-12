import type {
  customEditorAuthLocaleEn,
  customEditorFieldsLocaleEn,
  customEditorHeadersLocaleEn,
  customPathOverridesHintEn,
} from './locales/en';
import type { upstreamWebLocaleEn } from '@floway-dev/upstream-web/locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<
  typeof upstreamWebLocaleEn & {
    upstreams: {
      editor: {
        pathOverridesHint: typeof customPathOverridesHintEn;
        fields: typeof customEditorFieldsLocaleEn;
        auth: typeof customEditorAuthLocaleEn;
        headers: typeof customEditorHeadersLocaleEn;
      };
    };
  }
>;

export const { useTranslation } = createTypedTranslation<Texts>();
