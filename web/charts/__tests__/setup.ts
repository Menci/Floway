import { chartsSeriesEn } from '../src/locales/en';
import { chartsSeriesZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';

installDomTestEnvironment();
initTestI18n({
  'en': { translation: { monitoring: { charts: { series: chartsSeriesEn } } } },
  'zh-Hans': { translation: { monitoring: { charts: { series: chartsSeriesZhHans } } } },
});
