import { vertexWebRegistration } from '../src';
import { vertexWebEn } from '../src/locales/en';
import { vertexWebZhHans } from '../src/locales/zh-Hans';
import { setupUpstreamWebTestEnv } from '@floway-dev/upstream-web/testing';

setupUpstreamWebTestEnv({
  registration: vertexWebRegistration,
  localesEn: vertexWebEn,
  localesZhHans: vertexWebZhHans,
});
