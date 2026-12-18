import { loadLocale } from './resources';
import {
  i18n,
  initI18n,
  setLanguage,
} from '@floway-dev/web-i18n';
import {
  UI_TEXT_EDITOR_POST_PROCESSOR_NAME,
  isUiTextEditorEnabled,
  uiTextEditorPostProcessor,
} from '@floway-dev/web-ui-text-editor';

const uiTextEditorActive = isUiTextEditorEnabled();

await initI18n({
  loadLocale,
  bindI18nStore: 'added',
  ...(uiTextEditorActive
    ? {
        postProcessor: uiTextEditorPostProcessor,
        postProcessNames: [UI_TEXT_EDITOR_POST_PROCESSOR_NAME],
      }
    : {}),
});

// `@floway-dev/web-i18n` forwards `bindI18nStore` only when a post-processor is
// active, so set `react.bindI18nStore` directly as well to make `useTranslation`
// re-render whenever plugin locale bundles are added at runtime.
i18n.options.react = {
  ...i18n.options.react,
  bindI18nStore: 'added',
};

export { i18n, setLanguage };
