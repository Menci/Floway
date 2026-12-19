import { chatgptWebRegistration } from '../src';
import { chatgptWebEn } from '../src/locales/en';
import { chatgptWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: chatgptWebRegistration,
  localesEn: chatgptWebEn,
  localesZhHans: chatgptWebZhHans,
});
