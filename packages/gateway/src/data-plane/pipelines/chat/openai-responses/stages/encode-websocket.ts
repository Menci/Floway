import type { SelectedCandidate } from '../../../common/facts.ts';
import { chatFactsFor } from '../../common/facts.ts';
import { recordChatError } from '../../common/lib/chat-sse.ts';
import { firstOutputTokenSignal } from '../../common/lib/first-output-token.ts';
import { openAIResponsesFailureEvents, openAIResponsesStreamErrorPayload } from '../lib/stream-error.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const encodeOpenAIResponsesWebSocket = defineStage({
  name: 'openaiResponses.encode-websocket',
  through: {
    request: {
      needs: {},
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        candidate: optional<SelectedCandidate>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    const { outcome } = answer;
    if (outcome.kind === 'error') {
      recordChatError(scope.services, outcome, scope.signal, answer.candidate);
      return answer;
    }

    const startedAt = answer.http?.startedAt;
    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      let observedOutput = false;
      let sawTerminal = false;
      let sawError = false;
      const capture = (frame: ProtocolFrame<unknown>): void => {
        if (
          !observedOutput
          && startedAt !== undefined
          && firstOutputTokenSignal(frame, 'openaiResponses') !== null
        ) {
          producer.services.dump?.firstOutput(startedAt);
          observedOutput = true;
        }
        producer.services.dump?.clientFrame(frame);
      };

      for await (const item of producer.read(source)) {
        if (!item.ok) {
          if (producer.signal.aborted) {
            yield { ok: false, error: { kind: 'abort' as const, cause: producer.signal.reason } };
            return;
          }
          const { notification, failed } = openAIResponsesFailureEvents(item.error);
          if (notification !== undefined) capture(eventFrame(notification));
          if (failed !== undefined) capture(eventFrame(failed));
          producer.services.dump?.failed(item.error.cause);
          yield item;
          return;
        }
        if (isOpenAIResponsesTerminalEvent(item.value)) {
          sawTerminal = true;
        }
        if (item.value.type === 'error') {
          sawError = true;
          const payload = openAIResponsesStreamErrorPayload(item.value);
          producer.services.dump?.failed(
            typeof payload.message === 'string' ? payload.message : 'Upstream OpenAI Responses stream failed',
          );
        } else if (item.value.type === 'response.failed') {
          sawError = true;
          producer.services.dump?.failed(
            item.value.response.error?.message ?? 'Upstream OpenAI Responses stream failed',
          );
        }
        capture(eventFrame(item.value));
        yield item;
      }

      if (!sawTerminal && !sawError) {
        if (producer.signal.aborted) {
          yield { ok: false, error: { kind: 'abort' as const, cause: producer.signal.reason } };
          return;
        }
        producer.services.dump?.failed(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
        yield {
          ok: false,
          error: { kind: 'protocol' as const, cause: new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE) },
        };
      }
    });

    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
