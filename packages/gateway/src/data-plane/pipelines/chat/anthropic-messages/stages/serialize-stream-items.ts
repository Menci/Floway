import { chatFactsFor } from '../../common/facts.ts';
import { serializeProtocolItems, shouldSerializeStreamItems } from '../../common/lib/stream-compatibility.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

export const serializeAnthropicMessagesItems = defineStage({
  name: 'anthropicMessages.serialize-stream-items',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      provides: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const userAgent = getHeader(facts['http.headers'], 'user-agent');
    if (!shouldSerializeStreamItems(facts.model.enabledFlags, 'anthropicMessages', userAgent)) {
      return answer;
    }

    const stream = scope.wrapStream(
      answer.outcome.stream,
      (source, producer) => serializeProtocolItems<AnthropicMessagesStreamEventEx>(
        source,
        producer,
        event => {
          if (event.type === 'content_block_start') return { index: event.index, kind: 'start' };
          if (event.type === 'content_block_delta') return { index: event.index, kind: 'delta' };
          if (event.type === 'content_block_stop') return { index: event.index, kind: 'end' };
          return undefined;
        },
        event => event,
        { isError: event => event.type === 'error' },
      ),
    );
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
