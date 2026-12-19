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

export const i18nReady = initI18n({
  loadLocale,
  bindI18nStore: 'added',
  ...(uiTextEditorActive
    ? {
        postProcessor: uiTextEditorPostProcessor,
        postProcessNames: [UI_TEXT_EDITOR_POST_PROCESSOR_NAME],
      }
    : {}),
});

export { i18n, setLanguage };
