import type { vertexEditorLocaleEn } from './locales/en';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';

type Texts = FlattenCatalog<{
  upstreams: {
    editor: {
      vertex: typeof vertexEditorLocaleEn;
    };
  };
}>;

export const { useTranslation } = createTypedTranslation<Texts>();
