import { afterEach, expect, test } from 'vitest';

import { externalSessionTtlMs } from '../src/external-session.ts';
import { initEnv } from '@floway-dev/platform';

afterEach(() => initEnv(() => ''));

test.each(['0', '-1', 'week', 'Infinity'])('an unusable lifetime of %s is an error rather than the default', value => {
  initEnv(name => name === 'OIDC_SESSION_TTL_HOURS' ? value : undefined);
  expect(() => externalSessionTtlMs()).toThrow('OIDC_SESSION_TTL_HOURS');
});
