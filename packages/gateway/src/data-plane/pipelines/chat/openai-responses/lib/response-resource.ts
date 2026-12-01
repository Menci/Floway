import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  ClientOpenAIResponsesReasoning,
  ClientOpenAIResponsesStreamEvent,
  ClientOpenAIResponsesTextField,
  ClientOpenAIResponsesTool,
  ClientOpenAIResponsesUsage,
  ClientResponseResource,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';

// Responses resources are completed at the client boundary. The wire schema
// requires defaults such as `tools: []` for missing non-nullable fields and
// `null` for missing nullable fields.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2691-L2723
const stated = <T>(candidates: readonly (T | null | undefined)[], fallback: T): T =>
  candidates.find(value => value !== undefined && value !== null) ?? fallback;

const observed = <T>(candidates: readonly (T | null | undefined)[]): T | null => {
  const hit = candidates.find(value => value !== undefined);
  return hit === undefined ? null : hit;
};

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
  reasoning === null
    ? null
    : { ...reasoning, effort: reasoning.effort ?? null, summary: reasoning.summary ?? null };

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
  readonly request: Omit<CanonicalOpenAIResponsesPayload, 'input'>;
  readonly createdAt: number;
  readonly stored: boolean;
}

// Reference defaults matching OpenAI's ResponseResource schema:
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2726-L2778
// https://github.com/openai/openai-openapi/blob/db14b6e1712aaf5265cf5a6871adff7a9c61d31c/openapi.yaml#L44081-L44100
// https://github.com/openai/openai-openapi/blob/db14b6e1712aaf5265cf5a6871adff7a9c61d31c/openapi.yaml#L35856-L35873
// https://github.com/openai/openai-openapi/blob/db14b6e1712aaf5265cf5a6871adff7a9c61d31c/openapi.yaml#L35915-L35921
// https://github.com/openai/openai-openapi/blob/db14b6e1712aaf5265cf5a6871adff7a9c61d31c/openapi.yaml#L59062-L59068
// https://github.com/openai/openai-openapi/blob/db14b6e1712aaf5265cf5a6871adff7a9c61d31c/openapi.yaml#L32752-L32771
// https://github.com/openai/openai-openapi/blob/db14b6e1712aaf5265cf5a6871adff7a9c61d31c/openapi.yaml#L61500-L61518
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
    reasoning: completeReasoning(
      observed<NonNullable<OpenAIResponsesResultEx['reasoning']>>([upstream.reasoning, request.reasoning]),
    ),
    usage: completeUsageOrNull(observed([upstream.usage])),
  };
};

export const wrapResponseResourceCompletion = async function* (
  frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>,
  sources: ResponseResourceSources,
): AsyncGenerator<ProtocolFrame<ClientOpenAIResponsesStreamEvent>> {
  for await (const frame of frames) {
    if (frame.type !== 'event') {
      yield frame;
      continue;
    }
    const event = frame.event;
    switch (event.type) {
    case 'response.queued':
    case 'response.created':
    case 'response.in_progress':
      yield eventFrame({ ...event, response: completeResponseResource(event.response, sources, false) });
      continue;
    case 'response.completed':
    case 'response.incomplete':
    case 'response.failed':
      yield eventFrame({ ...event, response: completeResponseResource(event.response, sources, true) });
      continue;
    default:
      yield eventFrame(event);
    }
  }
};
