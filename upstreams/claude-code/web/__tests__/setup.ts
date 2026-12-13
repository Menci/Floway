import { claudeCodeWebRegistration } from '../src';
import { claudeCodeWebEn } from '../src/locales/en';
import { claudeCodeWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: claudeCodeWebRegistration,
  localesEn: claudeCodeWebEn,
  localesZhHans: claudeCodeWebZhHans,
});
