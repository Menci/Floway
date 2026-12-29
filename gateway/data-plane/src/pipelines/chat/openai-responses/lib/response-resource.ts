import {
  containsLazyText,
  isLazyText,
  unspillAllLazyText,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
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

// A required slot with no `null` alternative: `null` and `undefined` both mean
// "absent", and the schema gives absence no spelling, so a stated default
// terminates the chain.
const stated = <T>(candidates: readonly (T | null | undefined)[], fallback: T): T =>
  candidates.find(value => value !== undefined && value !== null) ?? fallback;

// A required slot with a `null` alternative: `null` is an observation, so only
// `undefined` continues the chain and the chain's own end is `null`.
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

// Both breakdowns are required whenever `usage` itself is an object. Shared
// with the compaction resource, whose `usage` uses the same `Usage` schema.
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

// Request defaults retained across streaming responses, excluding `input` so
// multi-megabyte conversation histories become eligible for GC immediately.
export type ResponseResourceRequestDefaults = Omit<CanonicalOpenAIResponsesPayload, 'input'>;

export const extractResponseResourceRequestDefaults = async (
  request: CanonicalOpenAIResponsesPayload<TextValue>,
  fileStore?: LazyTextBlobStore,
): Promise<ResponseResourceRequestDefaults> => {
  const { input: _input, instructions, tools, ...rest } = request;
  const resolvedInstructions = isLazyText(instructions)
    ? await unspillLazyText(instructions, fileStore)
    : instructions;
  const resolvedTools = tools != null && containsLazyText(tools)
    ? await unspillAllLazyText(tools, fileStore)
    : tools as OpenAIResponsesTool[] | null | undefined;
  return {
    ...rest,
    ...(resolvedInstructions === undefined ? {} : { instructions: resolvedInstructions }),
    ...(resolvedTools === undefined ? {} : { tools: resolvedTools }),
  };
};

export interface ResponseResourceSources {
  readonly request: ResponseResourceRequestDefaults;
  readonly createdAt: number;
  readonly stored: boolean;
}

// Completes all 31 required `ResponseResource` keys at client egress using
// gateway-owned session fields, upstream values, request values, and
// OpenResponses stated defaults where the schema forbids omission and `null`.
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
    // `previous_response_id` belongs to Floway's client session namespace: an
    // upstream's explicit `null` must not erase the client's ID and a stateful
    // upstream's own response ID must not leak across the gateway boundary.
    previous_response_id: request.previous_response_id ?? null,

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

export const completeOpenAIResponsesEventResource = (
  event: OpenAIResponsesStreamEventEx,
  sources: ResponseResourceSources,
): ClientOpenAIResponsesStreamEvent => {
  switch (event.type) {
  case 'response.queued':
  case 'response.created':
  case 'response.in_progress':
    return { ...event, response: completeResponseResource(event.response, sources, false) };
  case 'response.completed':
  case 'response.incomplete':
  case 'response.failed':
    return { ...event, response: completeResponseResource(event.response, sources, true) };
  default:
    return event;
  }
};
