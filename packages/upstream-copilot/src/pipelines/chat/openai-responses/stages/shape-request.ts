import { rawModelFor } from '../../../../models.ts';
import { copilotOperationFacts } from '../../../common/facts.ts';
import {
  deriveResponsesInitiator,
  fillEmptyNamespaceDescriptions,
  hasResponsesImage,
  stripCompactStore,
  stripImageGeneration,
  stripServiceTier,
} from '../lib/shape.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel, UpstreamPayload } from '@floway-dev/upstream';

type OpenAIResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

const reasoningEffortOf = (
  op: OpenAIResponsesOp,
  payload: CanonicalOpenAIResponsesPayload | CanonicalOpenAIResponsesCompactPayload,
): string | undefined => {
  if (op !== 'openaiResponses') return undefined;
  const effort = (payload as CanonicalOpenAIResponsesPayload).reasoning?.effort;
  return effort && effort !== 'none' ? effort : undefined;
};

export const createOpenAIResponsesShapeStage = <Op extends OpenAIResponsesOp>(
  op: Op,
  name = `copilot:${op === 'openaiResponses' ? 'openai-responses' : 'openai-responses-compact'}:shape`,
) => copilotOperationFacts<Op>().defineStage({
  name,
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
        payload: required<UpstreamPayload<Op>>(),
        'copilot.rawModelId': required<string>(),
      },
    },
  },
  execute: async (facts, scope) => {
    // Select the raw variant BEFORE stripping `service_tier` so `priority` /
    // `fast` routes to the `-fast` raw model id when the family provides one.
    // https://github.com/openai/codex/issues/32191
    const rawModel = rawModelFor(facts.model, 'openaiResponses', {
      reasoningEffort: reasoningEffortOf(op, facts.payload),
      fast: isFastServiceTier(facts.payload.service_tier),
    });

    let shaped = stripImageGeneration(
      stripServiceTier(
        fillEmptyNamespaceDescriptions(facts.payload),
      ),
    );
    if (op === 'openaiResponsesCompact') {
      shaped = stripCompactStore(shaped as CanonicalOpenAIResponsesCompactPayload) as UpstreamPayload<Op>;
    }

    let headers = setHeader(facts['http.headers'], 'x-initiator', deriveResponsesInitiator(shaped.input));
    if (hasResponsesImage(shaped.input)) {
      headers = setHeader(headers, 'copilot-vision-request', 'true');
    }

    return await scope.next({
      ...facts,
      'http.headers': headers,
      'copilot.rawModelId': rawModel.id,
      payload: shaped,
    });
  },
});
