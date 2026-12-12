import { uiTextEditorEn } from '../src/locales/en';
import { uiTextEditorZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n/testing';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';
import { uiEn } from '@floway-dev/web-ui/locales/en';
import { uiZhHans } from '@floway-dev/web-ui/locales/zh-Hans';

installDomTestEnvironment();
initTestI18n({
  'en': {
    translation: {
      ui: uiEn,
      uiTextEditor: uiTextEditorEn,
    },
  },
  'zh-Hans': {
    translation: {
      ui: uiZhHans,
      uiTextEditor: uiTextEditorZhHans,
    },
  },
});
