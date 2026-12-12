import { uiTextEditorEn } from '../src/locales/en';
import { uiTextEditorZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';
import { uiCommonEn } from '@floway-dev/web-ui/locales/en';
import { uiCommonZhHans } from '@floway-dev/web-ui/locales/zh-Hans';

installDomTestEnvironment();
initTestI18n({
  'en': {
    translation: {
      common: {
        ...uiCommonEn,
        save: 'Save',
        uiTextEditor: uiTextEditorEn,
      },
    },
  },
  'zh-Hans': {
    translation: {
      common: {
        ...uiCommonZhHans,
        save: '保存',
        uiTextEditor: uiTextEditorZhHans,
      },
    },
  },
});
