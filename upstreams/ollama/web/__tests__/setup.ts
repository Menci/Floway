import { ollamaWebRegistration } from '../src/index';
import { ollamaWebEn } from '../src/locales/en';
import { ollamaWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: ollamaWebRegistration,
  localesEn: ollamaWebEn,
  localesZhHans: ollamaWebZhHans,
});
