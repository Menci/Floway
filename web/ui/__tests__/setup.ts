import { uiCommonEn } from '../src/locales/en';
import { uiCommonZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';

installDomTestEnvironment();
initTestI18n({
  'en': { translation: { common: uiCommonEn } },
  'zh-Hans': { translation: { common: uiCommonZhHans } },
});
