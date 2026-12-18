import { expect, test } from 'vitest';

import { dumpUpstreamRefSchema } from '../src/dump-schemas.ts';

test('dumpUpstreamRefSchema validates open upstream kind slugs', () => {
  const base = { id: 'up_1', name: 'Acme', hue: 210 };
  expect(dumpUpstreamRefSchema.safeParse({ ...base, kind: 'acme-ai' }).success).toBe(true);
  expect(dumpUpstreamRefSchema.safeParse({ ...base, kind: 'Bad_Kind' }).success).toBe(false);
});
