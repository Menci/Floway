import { useMemo } from 'react';

import type { uiTextEditorEn } from '../locales/en';
import { withoutUiTextEditorMarkers } from '../markers';
import { createTypedTranslation, type CatalogTFunction, type FlattenCatalog } from '@floway-dev/web-i18n';
import type { uiCommonEn } from '@floway-dev/web-ui/locales/en';

type EditorTexts = FlattenCatalog<{
  common: typeof uiCommonEn & {
    uiTextEditor: typeof uiTextEditorEn;
  };
}>;

const { useTranslation } = createTypedTranslation<EditorTexts>();
type EditorTFunction = CatalogTFunction<EditorTexts>;

// Wraps `useTranslation` so UI text editor chrome never embeds zero-width
// tracking markers into its own DOM nodes.
export const useEditorTranslation = () => {
  const { t, i18n } = useTranslation();
  const editorT = useMemo<EditorTFunction>(
    () => ((...args: Parameters<EditorTFunction>) =>
      withoutUiTextEditorMarkers(() => (t as (...a: unknown[]) => string)(...args))) as EditorTFunction,
    [t],
  );
  return { t: editorT, i18n };
};
