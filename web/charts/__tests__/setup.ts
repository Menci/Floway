import { chartsEn } from '../src/locales/en';
import { chartsZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n/testing';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';

installDomTestEnvironment();
initTestI18n({
  'en': { translation: { charts: chartsEn } },
  'zh-Hans': { translation: { charts: chartsZhHans } },
});
