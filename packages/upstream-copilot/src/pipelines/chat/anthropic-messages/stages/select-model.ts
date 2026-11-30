import { rawModelFor, readCopilotRawModels } from '../../../../catalog.ts';
import { CONTEXT_1M_BETA, copilotModelSupportsFastVariant } from '../../../../model-selection.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { formatAnthropicMessagesError } from '../../../common/lib/format-errors.ts';
import { callerAnthropicBetas } from '../../common/lib/anthropic-beta.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessages'>();

export const selectModel = space.defineStage({
  name: 'copilot.anthropicMessages.selectModel',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        model: required<UpstreamModelSnapshot>(),
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'copilot.modelId': required<string>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  async execute(facts, scope) {
    // Anthropic Fast Mode is a hard request-side contract with no silent fallback.
    // https://docs.claude.com/en/build-with-claude/fast-mode
    // https://github.com/Yeachan-Heo/gajae-code/blob/5389a2dd3af9391b597198d0b7b775888cb4958b/packages/ai/test/anthropic-fast-mode.test.ts
    const rawModels = readCopilotRawModels(facts.model);
    if (facts.payload.speed === 'fast' && !copilotModelSupportsFastVariant(rawModels)) {
      return {
        http: { status: 400, statusText: 'Bad Request', headers: [['content-type', 'application/json']], body: null },
        outcome: {
          kind: 'error',
          source: 'local',
          error: formatAnthropicMessagesError(400, `'${facts.model.id}' does not support the \`speed\` parameter.`),
        },
      };
    }

    const { id } = rawModelFor(facts.model, 'anthropicMessages', {
      context1m: callerAnthropicBetas(facts['http.headers']).includes(CONTEXT_1M_BETA),
      reasoningEffort: facts.payload.output_config?.effort ?? undefined,
      fast: facts.payload.speed === 'fast',
    });
    return await scope.next({ ...facts, 'copilot.modelId': id });
  },
});
