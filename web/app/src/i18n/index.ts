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
  ...(uiTextEditorActive
    ? {
        postProcessor: uiTextEditorPostProcessor,
        postProcessNames: [UI_TEXT_EDITOR_POST_PROCESSOR_NAME],
        bindI18nStore: 'added',
      }
    : {}),
});

export { i18n, setLanguage };
