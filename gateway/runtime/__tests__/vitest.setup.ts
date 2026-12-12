import { trackBackground } from './test-utils/background-tracker.ts';
import { initBackgroundSchedulerResolver } from '../src/background.ts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { createNoopDumpBroker, createNoopDumpStore } from '@floway-dev/gateway-dump/testing';
import { directFetcher } from '@floway-dev/http';
import { initEnv, initFetch, initRuntimeKind, initTimingSafeEqual } from '@floway-dev/platform';

// Production always initializes the environment getter at boot. Mirror that
// here with a neutral default; tests needing real values (RUNTIME_LOCATION,
// ADMIN_KEY, …) re-init with their own getter.
initEnv(() => '');
// Tests run as 'node' by default. The few tests that exercise CF-specific
// runtime behaviour re-init this with 'cloudflare'.
initRuntimeKind('node');
initTimingSafeEqual((a, b) => a.every((byte, index) => byte === b[index]));
initFetch(directFetcher);

initBackgroundSchedulerResolver(_c => trackBackground);

initDumpStore(createNoopDumpStore());
initDumpBroker(createNoopDumpBroker());
