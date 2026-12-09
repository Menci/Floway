import { z } from 'zod';

import { required, type HttpHeaders, type Result } from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const ALPHA_SEARCH_CORE_REQUEST = {
  'inbound.http.headers': required,
  payload: required,
} as const;

const domainListSchema = z.array(z.string());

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
  search_context_size: z.enum(['low', 'medium', 'high']).exactOptional(),
  image_settings: z.looseObject({
    max_results: z.number().int().nonnegative().exactOptional(),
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
export const alphaSearchRequestSchema = z.looseObject({
  commands: z.looseObject({}).exactOptional(),
  settings: searchSettingsSchema.exactOptional(),
});

export type AlphaSearchRequest = z.infer<typeof alphaSearchRequestSchema>;

export interface AlphaSearchSubRequestInput {
  'inbound.http.headers': HttpHeaders;
  payload: Record<string, unknown>;
}

export interface AlphaSearchSubRequestOutput {
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  response: Result<
    UpstreamProtocolResponse<'alphaSearch'>,
    UpstreamOperationError<'alphaSearch'>
  >;
}
