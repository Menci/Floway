import { rawModelFor } from '../../../../models.ts';
import { dispatchCopilotHttp } from '../../../common/lib/dispatch.ts';
import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import {
  createStreamItemIdState,
  normalizeStreamEvent,
} from '../lib/item-id-membrane.ts';
import { deriveResponsesHeaders, prepareResponsesPayload } from '../lib/payload.ts';
import { carryResources, ok, optional, required, transformStream } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  UPSTREAM_CLOSED_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

const WHITESPACE_ABORT_MESSAGE = 'Tool call arguments contained excessive whitespace, indicating a degenerate response.';

const openaiResponsesReasoningEffort = (body: CanonicalOpenAIResponsesPayload): string | undefined =>
  body.reasoning?.effort && body.reasoning.effort !== 'none' ? body.reasoning.effort : undefined;

const whitespaceAbortErrorEvent = (): OpenAIResponsesStreamEventEx => ({
  type: 'error',
  message: WHITESPACE_ABORT_MESSAGE,
  code: 'api_error',
});

export const copilotOpenAIResponsesDispatchRequestStage = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'copilot:openai-responses:dispatch-request',
  request: {
    needs: UPSTREAM_CLOSED_REQUEST,
    provides: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
    },
  },
  response: {
    needs: {
      'outbound.http.head': required,
      response: required,
    },
    provides: {
      response: required,
      model: optional,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
    response: required,
  },
  execute: async (req, scope) => {
    // `service_tier` naming the accelerated lane picks `-fast` when available
    // and silently falls back to the base variant otherwise, since Copilot
    // reports the actually served tier on the response.
    // https://github.com/openai/codex/issues/32191
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      reasoningEffort: openaiResponsesReasoningEffort(req.payload),
      fast: isFastServiceTier(req.payload.service_tier),
    });

    const prepared = await prepareResponsesPayload(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    );
    const extraHeaders = deriveResponsesHeaders(prepared.input);

    const res = await dispatchCopilotHttp({
      req,
      path: '/responses',
      body: { kind: 'json', value: { ...prepared, model: rawModel.id, stream: true } },
      wireModelId: rawModel.id,
      extraHeaders,
      next: scope.next,
      scope,
    });

    if (!res.response.ok) return res;

    const transformed = transformStream(scope, res.response.value, (reader, producer) => (async function* () {
      const whitespaceByOutputIndex = new Map<number, number>();
      const itemIdState = createStreamItemIdState();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (event.type === 'response.function_call_arguments.delta') {
            const current = whitespaceByOutputIndex.get(event.output_index) ?? 0;
            const { count, exceeded } = checkWhitespaceOverflow(event.delta, current);
            whitespaceByOutputIndex.set(event.output_index, count);
            if (exceeded) {
              producer.log.warn('Copilot: infinite whitespace detected in OpenAI Responses function call arguments, aborting stream');
              yield ok(whitespaceAbortErrorEvent());
              reader.discard();
              return;
            }
          }
          yield ok(normalizeStreamEvent(event, itemIdState));
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: carryResources(ok(transformed), transformed),
    };
  },
});
