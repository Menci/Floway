import { kimiCodeWebRegistration } from '../src/index';
import { kimiCodeWebEn } from '../src/locales/en';
import { kimiCodeWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: kimiCodeWebRegistration,
  localesEn: kimiCodeWebEn,
  localesZhHans: kimiCodeWebZhHans,
});
