import { CONTEXT_1M_BETA, copilotModelSupportsFastVariant } from '../../../../model-selection.ts';
import { rawModelFor, type CopilotUpstreamData } from '../../../../models.ts';
import { copilotOpSpaces, type CopilotOpRequest } from '../../../space.ts';
import { err, optional, required, type Step } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  jsonProtocolError,
  UPSTREAM_OP_SLUG,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

type AnthropicMessagesOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

const anthropicMessagesReasoningEffort = (body: AnthropicMessagesPayload): string | undefined =>
  body.output_config?.effort ?? undefined;

export const createSelectVariantStage = <Op extends AnthropicMessagesOp>(
  op: Op,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:select-variant`,
    request: {
      needs: { model: required, payload: required },
      provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
    },
    response: {
      needs: { response: required },
      provides: { usageModelKey: optional },
    },
    shortCircuit: {
      'http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const { body, anthropicBeta } = req.payload;
      // Fast Mode is a hard contract on the request side: Anthropic returns HTTP
      // 400 invalid_request_error when a model does not support it, with no
      // silent fallback to standard speed. Copilot never echoes `usage.speed`,
      // so validate before variant selection and dispatch.
      // https://docs.claude.com/en/build-with-claude/fast-mode
      // https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/ai/test/anthropic-fast-mode.test.ts
      if (op === 'anthropicMessages' && body.speed === 'fast') {
        const upstreamData = req.model.upstreamData as CopilotUpstreamData;
        if (!copilotModelSupportsFastVariant(upstreamData.rawModels)) {
          return {
            'http.head': null,
            response: err(jsonProtocolError(
              400,
              {
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: `'${req.model.id}' does not support the \`speed\` parameter.`,
                },
              },
              'local',
            )),
          };
        }
      }

      const rawModel = rawModelFor(req.model, 'anthropicMessages', {
        context1m: anthropicBeta.includes(CONTEXT_1M_BETA),
        reasoningEffort: anthropicMessagesReasoningEffort(body),
        ...(op === 'anthropicMessages' ? { fast: body.speed === 'fast' } : {}),
      });

      const res = await scope.next({
        ...req,
        'copilot.rawModelId': rawModel.id,
        'copilot.headers': [],
      });
      if (op === 'anthropicMessages' && rawModel.id !== req.model.upstreamModelId && res.response.ok) {
        return { ...res, usageModelKey: rawModel.id };
      }
      return res;
    },
  });
};
