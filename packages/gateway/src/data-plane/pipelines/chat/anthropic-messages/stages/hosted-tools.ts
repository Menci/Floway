import {
  anthropicMessagesWebSearchInvalidRequestBody,
  prepareAnthropicMessagesWebSearchShimRequest,
  rewriteAnthropicMessagesWebSearchEventsToNative,
  type AnthropicMessagesWebSearchExecutor,
  type AnthropicMessagesWebSearchStreamItem,
} from './hosted-tools/web-search.ts';
import {
  chatFactsFor,
  type ChatSearchSubRequestEntries,
  type LocalWebSearchSubRequestExitFacts,
} from '../../common/facts.ts';
import { localChatAnswer } from '../../common/lib/local-answer.ts';
import { anthropicMessagesDebugError } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { ChatTargetApi, UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

export const createAnthropicMessagesHostedToolsStage = (
  searchEntries: Pick<ChatSearchSubRequestEntries, 'localWebSearch'>,
) => defineStage({
  name: 'anthropicMessages.hosted-tools',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
      },
      provides: { payload: required<AnthropicMessagesPayload>() },
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      consumes: [],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  async execute(facts, scope) {
    if (
      facts.target === 'anthropicMessages'
      && !facts.model.enabledFlags.includes('anthropic-messages-web-search-shim')
    ) {
      return await scope.next(facts);
    }

    const prepared = prepareAnthropicMessagesWebSearchShimRequest(facts.payload);
    if (prepared.type === 'invalid-request') {
      return localChatAnswer(400, anthropicMessagesWebSearchInvalidRequestBody(prepared.message));
    }
    if (prepared.state.mode === 'inactive') {
      return await scope.next(facts);
    }

    if (prepared.state.mode === 'active') {
      const configured = await scope.services.localWebSearch.getBackend();
      if (configured.type !== 'enabled') {
        const message = configured.type === 'disabled'
          ? 'Native Anthropic Messages web search requires an enabled search backend.'
          : `Native Anthropic Messages web search is missing the configured ${configured.backend} credential.`;
        return localChatAnswer(500, anthropicMessagesDebugError(new Error(message)));
      }
    }

    const answer = await scope.next({ ...facts, payload: prepared.payload });
    if (answer.outcome.kind !== 'stream') return answer;

    const stream = scope.wrapStream(answer.outcome.stream, async function* (inner, producer) {
      const search: AnthropicMessagesWebSearchExecutor = async query => {
        if (producer.signal.aborted) return { kind: 'abort', cause: producer.signal.reason };
        const call = producer.run(
          searchEntries.localWebSearch,
          {
            'http.headers': [],
            'serve.startedAt': Date.now(),
            webSearch: { kind: 'provider', query },
          },
          { services: producer.services.createSubRequestServices() },
        );
        let subAnswer: LocalWebSearchSubRequestExitFacts;
        try {
          subAnswer = await call;
        } catch (error) {
          producer.abort(call).discard();
          throw error;
        }
        producer.abort(call).discard();

        const result = subAnswer.webSearch;
        if (result.kind === 'provider' && result.result.type === 'ok') return result.result;
        if (producer.signal.aborted) return { kind: 'abort', cause: producer.signal.reason };
        if (result.kind === 'provider') return result.result;
        if (result.kind === 'abort') return result;
        throw new TypeError('Expected an Anthropic Messages web search provider result');
      };

      const cursor = producer.read(inner);
      let sourceState: 'open' | 'done' | 'err' = 'open';
      const source: AsyncIterable<AnthropicMessagesWebSearchStreamItem> = {
        [Symbol.asyncIterator]: () => ({
          async next() {
            if (sourceState !== 'open') return { done: true, value: undefined };
            const item = await cursor.next();
            if (item.done) {
              sourceState = 'done';
              return item;
            }
            if (!item.value.ok) {
              sourceState = 'err';
            }
            return item;
          },
        }),
      };

      for await (const item of rewriteAnthropicMessagesWebSearchEventsToNative(source, prepared.state, search)) {
        yield item;
        if (!item.ok) {
          if (sourceState === 'open') cursor.discard();
          return;
        }
      }

      if (sourceState === 'open') {
        cursor.discard();
      }
    });

    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
