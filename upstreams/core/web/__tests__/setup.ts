import { upstreamWebEn } from '../src/locales/en';
import { upstreamWebZhHans } from '../src/locales/zh-Hans';
import { initTestI18n } from '@floway-dev/web-i18n/testing';
import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';
import { uiEn } from '@floway-dev/web-ui/locales/en';
import { uiZhHans } from '@floway-dev/web-ui/locales/zh-Hans';

installDomTestEnvironment();
initTestI18n({
  'en': { translation: { ui: uiEn, upstreamWeb: upstreamWebEn } },
  'zh-Hans': { translation: { ui: uiZhHans, upstreamWeb: upstreamWebZhHans } },
});
