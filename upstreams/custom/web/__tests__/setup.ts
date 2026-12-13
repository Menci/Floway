import { customWebRegistration } from '../src';
import { customWebEn } from '../src/locales/en';
import { customWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: customWebRegistration,
  localesEn: customWebEn,
  localesZhHans: customWebZhHans,
});
