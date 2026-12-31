import { z } from 'zod';

import { createParseHttpStage } from '../../../common/index.ts';
import { readSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';
import { required } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import {
  OPENAI_ALPHA_SEARCH_CONTEXT_SIZES,
  type OpenAIAlphaSearchPayload,
} from '@floway-dev/protocols/openai-alpha-search';

const domainListSchema = z.array(z.string());

const nonNegativeSafeJsonIntegerSchema = z.custom<MaybeRaw<number>>(
  value => {
    const parsed = readSafeJsonInteger(value);
    return parsed !== undefined && parsed >= 0;
  },
  { message: 'Expected a non-negative safe integer' },
);

// OpenAI Codex SearchSettings schema. Loose objects keep future fields intact
// for passthrough while local providers consume the routing fields they support.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L215-L295
const searchSettingsSchema = z.looseObject({
  filters: z.looseObject({
    allowed_domains: domainListSchema.exactOptional(),
    blocked_domains: domainListSchema.exactOptional(),
  }).exactOptional(),
  user_location: z.looseObject({
    type: z.literal('approximate').exactOptional(),
    city: z.string().exactOptional(),
    region: z.string().exactOptional(),
    country: z.string().exactOptional(),
    timezone: z.string().exactOptional(),
  }).exactOptional(),
  search_context_size: z.enum(OPENAI_ALPHA_SEARCH_CONTEXT_SIZES).exactOptional(),
  image_settings: z.looseObject({
    max_results: nonNegativeSafeJsonIntegerSchema.exactOptional(),
    caption: z.boolean().exactOptional(),
  }).exactOptional(),
  allowed_callers: z.array(z.enum(['direct', 'shell', 'code_interpreter'])).exactOptional(),
  external_web_access: z.union([
    z.boolean(),
    z.enum(['cached', 'indexed', 'live']),
  ]).exactOptional(),
});

// `commands` is validated only as an object; per-kind arrays are parsed by the
// shared command engine so passthrough stays lossless and the local capability
// gate can reject unimplemented fields explicitly.
const alphaSearchRequestSchema = z.looseObject({
  id: z.string().exactOptional(),
  commands: z.looseObject({}).exactOptional(),
  settings: searchSettingsSchema.exactOptional(),
}) satisfies z.ZodType<OpenAIAlphaSearchPayload>;

export const parseAlphaSearchHttpStage = createParseHttpStage(
  'gateway:alpha-search:parse-http',
  { payload: required<OpenAIAlphaSearchPayload>() },
  body => {
    if (body.kind !== 'json') return { error: openaiErrorBody('Malformed JSON in request body') };
    const validated = alphaSearchRequestSchema.safeParse(body.value);
    if (!validated.success) return { error: openaiErrorBody(validated.error.issues[0]?.message ?? 'Invalid input') };
    return { payload: validated.data };
  },
);
