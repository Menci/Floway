import { openaiInternalErrorPayload } from '../../../common/lib/errors.ts';
import type { HttpStreamError } from '@floway-dev/http';
import {
  isJsonObject,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  ClientOpenAIResponsesReasoning,
  ClientOpenAIResponsesTextField,
  ClientOpenAIResponsesTool,
  ClientOpenAIResponsesUsage,
  ClientResponseResource,
  OpenAIResponsesResultEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import { toInternalDebugError, type ProtocolError } from '@floway-dev/upstream';

const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['invalid_prompt', 400],
  ['authentication_error', 401],
  ['invalid_api_key', 401],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['unprocessable_entity_error', 422],
  ['rate_limit_error', 429],
  ['rate_limit_exceeded', 429],
  ['insufficient_quota', 429],
  ['server_error', 500],
  ['internal_error', 500],
  ['api_error', 500],
  ['overloaded_error', 503],
]);

// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
export const openAIResponsesErrorHttpStatus = (notification: JsonObject): number => {
  const payload = isJsonObject(notification.error) ? notification.error : notification;
  const details = isJsonObject(payload.provider_specific_fields) ? payload.provider_specific_fields : undefined;
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};

export const protocolErrorFromOpenAIResponsesStreamError = (
  err: ProtocolStreamError<HttpStreamError>,
): ProtocolError => {
  if (err.kind === 'protocol' && err.event !== undefined) {
    const rawNotification = err.event.notification;
    if (isJsonObject(rawNotification) && rawNotification.type === 'error') {
      const { sequence_number: _seq, ...body } = rawNotification;
      return {
        source: 'upstream',
        status: openAIResponsesErrorHttpStatus(rawNotification),
        body,
      };
    }
    const rawFailed = err.event.failed;
    if (
      isJsonObject(rawFailed)
      && rawFailed.type === 'response.failed'
      && isJsonObject(rawFailed.response)
      && isJsonObject(rawFailed.response.error)
    ) {
      return {
        source: 'upstream',
        status: openAIResponsesErrorHttpStatus(rawFailed.response.error),
        body: { error: rawFailed.response.error },
      };
    }
  }

  const cause = err.kind === 'transport' ? new Error(err.message, { cause: err.cause }) : err.cause;
  return {
    source: 'upstream',
    status: 502,
    body: openaiInternalErrorPayload(toInternalDebugError(cause)),
  };
};

// Codex reads this header on upgrade and HTTP responses as the signal that
// server-reported usage accounts for historical encrypted reasoning.
// https://github.com/openai/codex/blob/a9b0815167c27ab13719dd12d13b63e02b70d221/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L489-L539
export const OPENAI_RESPONSES_REASONING_INCLUDED_HEADER = 'x-reasoning-included';
export const OPENAI_RESPONSES_REASONING_INCLUDED_VALUE = 'true';

const stated = <T>(candidates: readonly (T | null | undefined)[], fallback: T): T =>
  candidates.find(value => value !== undefined && value !== null) ?? fallback;

const observed = <T>(candidates: readonly (T | null | undefined)[]): T | null => {
  const hit = candidates.find(value => value !== undefined);
  return hit === undefined ? null : hit;
};

// Response tool schemas require `description`, `parameters`, and `strict` as
// nullable fields even when omitted on the request.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2141-L2192
const completeTool = (tool: OpenAIResponsesTool): ClientOpenAIResponsesTool =>
  tool.type !== 'function'
    ? tool
    : {
        ...tool,
        description: tool.description ?? null,
        parameters: tool.parameters ?? null,
        strict: tool.strict ?? null,
      };

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2298-L2319
const completeText = (text: NonNullable<OpenAIResponsesResultEx['text']>): ClientOpenAIResponsesTextField =>
  ({ ...text, format: text.format ?? { type: 'text' } });

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2320-L2359
const completeReasoning = (
  reasoning: NonNullable<OpenAIResponsesResultEx['reasoning']> | null,
): ClientOpenAIResponsesReasoning | null =>
  reasoning === null ? null : { ...reasoning, effort: reasoning.effort ?? null, summary: reasoning.summary ?? null };

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2384-L2429
export const completeUsage = (
  usage: NonNullable<OpenAIResponsesResultEx['usage']>,
): ClientOpenAIResponsesUsage => ({
  ...usage,
  input_tokens_details: usage.input_tokens_details ?? { cached_tokens: 0 },
  output_tokens_details: usage.output_tokens_details ?? { reasoning_tokens: 0 },
});

const completeUsageOrNull = (
  usage: NonNullable<OpenAIResponsesResultEx['usage']> | null,
): ClientOpenAIResponsesUsage | null =>
  usage === null ? null : completeUsage(usage);

export interface ResponseResourceSources {
  readonly request: CanonicalOpenAIResponsesPayload;
  readonly createdAt: number;
  readonly stored: boolean;
}

// Completes every required key on `ResponseResource` at the client-facing egress
// boundary, preferring upstream-observed values, then request echoes, then the
// OpenResponses reference defaults.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2691-L2778
export const completeResponseResource = (
  upstream: OpenAIResponsesResultEx,
  sources: ResponseResourceSources,
  terminal: boolean,
): ClientResponseResource => {
  const { request } = sources;
  return {
    ...upstream,
    created_at: sources.createdAt,
    completed_at: terminal ? Math.floor(Date.now() / 1000) : null,
    store: sources.stored,
    tools: stated<OpenAIResponsesTool[]>([upstream.tools, request.tools], []).map(completeTool),
    tool_choice: stated([upstream.tool_choice, request.tool_choice], 'auto'),
    truncation: stated([upstream.truncation, request.truncation], 'disabled'),
    parallel_tool_calls: stated([upstream.parallel_tool_calls, request.parallel_tool_calls], true),
    text: completeText(stated<NonNullable<OpenAIResponsesResultEx['text']>>([upstream.text, request.text], {})),
    top_p: stated([upstream.top_p, request.top_p], 1),
    presence_penalty: stated([upstream.presence_penalty, request.presence_penalty], 0),
    frequency_penalty: stated([upstream.frequency_penalty, request.frequency_penalty], 0),
    top_logprobs: stated([upstream.top_logprobs, request.top_logprobs], 0),
    temperature: stated([upstream.temperature, request.temperature], 1),
    background: stated([upstream.background, request.background], false),
    service_tier: stated([upstream.service_tier, request.service_tier], 'default'),
    metadata: stated<Record<string, string>>([upstream.metadata, request.metadata], {}),
    previous_response_id: observed([upstream.previous_response_id, request.previous_response_id]),
    instructions: observed([upstream.instructions, request.instructions]),
    max_output_tokens: observed([upstream.max_output_tokens, request.max_output_tokens]),
    max_tool_calls: observed([upstream.max_tool_calls, request.max_tool_calls]),
    safety_identifier: observed([upstream.safety_identifier, request.safety_identifier]),
    prompt_cache_key: observed([upstream.prompt_cache_key, request.prompt_cache_key]),
    reasoning: completeReasoning(observed<NonNullable<OpenAIResponsesResultEx['reasoning']>>([upstream.reasoning, request.reasoning])),
    usage: completeUsageOrNull(observed([upstream.usage])),
  };
};
