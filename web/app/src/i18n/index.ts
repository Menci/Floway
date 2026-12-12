import { loadLocale } from './resources';
import {
  ensureLocaleLoaded,
  i18n,
  initI18n,
  setLanguage,
} from '@floway-dev/web-i18n';
import {
  UI_TEXT_EDITOR_POST_PROCESSOR_NAME,
  installUiTextEditorFluentFreeze,
  isUiTextEditorEnabled,
  uiTextEditorPostProcessor,
} from '@floway-dev/web-ui-text-editor';

installUiTextEditorFluentFreeze();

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

export { ensureLocaleLoaded, i18n, setLanguage };
