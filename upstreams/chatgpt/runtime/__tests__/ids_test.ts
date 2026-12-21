import { validate, version } from 'uuid';
import { expect, test } from 'vitest';

import { contentSessionId } from '../src/ids.ts';
import { stubIncrementalByteHasher } from '@floway-dev/upstream/testing';

test('contentSessionId derives a stable UUIDv4-shaped id from the content and the hasher key', () => {
  const hasher = stubIncrementalByteHasher('key-a');
  const value = [null, [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }]];
  const id = contentSessionId(hasher, value);

  expect(validate(id)).toBe(true);
  expect(version(id)).toBe(4);
  expect(contentSessionId(hasher, structuredClone(value))).toBe(id);
  expect(contentSessionId(hasher, [...value, 'more'])).not.toBe(id);
  expect(contentSessionId(stubIncrementalByteHasher('key-b'), value)).not.toBe(id);
});
