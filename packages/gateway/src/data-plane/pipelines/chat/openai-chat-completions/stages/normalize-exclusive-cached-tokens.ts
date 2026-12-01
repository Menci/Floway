import { foldsExclusiveCacheTokens } from '../../../common/lib/telemetry/usage.ts';
import { chatFactsFor } from '../../common/facts.ts';
import { mapProtocolEvents } from '../../common/lib/stream-transform.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsUsageEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

const readNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

// Restore OpenAI's inclusive input-token contract on upstreams that report
// cache buckets alongside `prompt_tokens`.
// https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049
// https://github.com/Portkey-AI/gateway/blob/669825cbe89ee51569918b8f78a9db486fd69dd4/src/providers/anthropic/chatComplete.ts#L612-L627
const rewriteInboundUsage = (
  chunk: OpenAIChatCompletionsStreamEvent,
  declaredExclusive: boolean,
  identity: string,
): OpenAIChatCompletionsStreamEvent => {
  const usage = chunk.usage;
  if (!isJsonObject(usage)) return chunk;
  const inputTokens = readNumber(usage.prompt_tokens);
  const outputTokens = readNumber(usage.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return chunk;

  const rawDetails: unknown = usage.prompt_tokens_details;
  const details = isJsonObject(rawDetails) ? rawDetails : undefined;
  const cacheRead = readNumber(details?.cached_tokens) ?? 0;
  const cacheWrite = readNumber(details?.cache_creation_input_tokens)
    ?? readNumber(details?.cache_write_tokens)
    ?? 0;
  if (cacheRead === 0 && cacheWrite === 0) return chunk;

  const fold = foldsExclusiveCacheTokens(declaredExclusive, {
    inputTokens,
    outputTokens,
    totalTokens: readNumber(usage.total_tokens),
    cacheRead,
    cacheWrite,
  }, identity);
  if (!fold) return chunk;

  const nextUsage: OpenAIChatCompletionsUsageEx = {
    ...(usage as OpenAIChatCompletionsUsageEx),
    prompt_tokens: inputTokens + cacheRead + cacheWrite,
  };
  return { ...chunk, usage: nextUsage };
};

export const normalizeOpenAIChatCompletionsExclusiveCachedTokens = defineStage({
  name: 'openaiChatCompletions.normalize-exclusive-cached-tokens',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const declaredExclusive = facts.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.upstream.id}/${facts.model.id}`;
    const stream = scope.wrapStream(
      answer.outcome.stream,
      (source, producer) => mapProtocolEvents<OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsStreamEvent>(
        source,
        producer,
        event => rewriteInboundUsage(event, declaredExclusive, identity),
      ),
    );
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
