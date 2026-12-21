import { uiEn } from '../src/locales/en';
import { uiZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n/testing';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';

installDomTestEnvironment();
initTestI18n({
  'en': { translation: { ui: uiEn } },
  'zh-Hans': { translation: { ui: uiZhHans } },
});
