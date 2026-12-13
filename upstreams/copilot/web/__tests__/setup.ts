import { copilotWebRegistration } from '../src';
import { copilotWebEn } from '../src/locales/en';
import { copilotWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: copilotWebRegistration,
  localesEn: copilotWebEn,
  localesZhHans: copilotWebZhHans,
});
