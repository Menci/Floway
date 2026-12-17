import { expectTypeOf, test } from 'vitest';

import type { TextValue, UnspilledText } from '@floway-dev/json-shared';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

test('unspilling a canonical Responses payload yields a plain-string canonical payload', () => {
  expectTypeOf<UnspilledText<CanonicalOpenAIResponsesPayload<TextValue>>>()
    .toExtend<CanonicalOpenAIResponsesPayload>();
});
