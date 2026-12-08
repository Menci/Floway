import { selectKimiCodeModel } from '../../../model-selection.ts';
import {
  kimiCodeOpSpaces,
  type KimiCodeLane,
  type KimiCodeOp,
  type KimiCodeOpRequest,
  type KimiCodeOpSpace,
} from '../../space.ts';
import { err, ok, optional, required, type Result, type Step } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import {
  jsonProtocolError,
  UPSTREAM_OP_SLUG,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

type KimiCodeModelSelection = {
  readonly modelId: string;
  readonly lane: KimiCodeLane;
};

const fastModeRequiredError = (model: UpstreamModel, field: 'service_tier' | 'speed'): ProtocolError =>
  jsonProtocolError(
    400,
    {
      ...(field === 'speed' ? { type: 'error' } : {}),
      error: {
        type: 'invalid_request_error',
        message: `'${model.id}' is only available with fast mode selected; set \`${field}: "${field === 'speed' ? 'fast' : FAST_SERVICE_TIER}"\`.`,
      },
    },
    'local',
  );

const selectMessagesModel = (
  model: UpstreamModel,
  speed: unknown,
): Result<KimiCodeModelSelection, ProtocolError> => {
  // Anthropic generally rejects fast requests on unsupported models, with a
  // documented exception. We reject them here; OpenAI permits a standard-speed
  // response carrying the selected tier.
  // https://platform.claude.com/docs/en/build-with-claude/fast-mode
  // https://developers.openai.com/api/docs/guides/priority-processing
  const selection = selectKimiCodeModel(model, speed === 'fast');
  if (speed === 'fast' && selection?.lane !== 'fast') {
    return err(
      jsonProtocolError(
        400,
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `'${model.id}' does not support fast mode; omit \`speed\` or set \`speed: "standard"\`.`,
          },
        },
        'local',
      ),
    );
  }
  if (selection === undefined) return err(fastModeRequiredError(model, 'speed'));
  return ok(selection);
};

const selectOpenAIModel = (
  model: UpstreamModel,
  serviceTier: string | null | undefined,
): Result<KimiCodeModelSelection, ProtocolError> => {
  const selection = selectKimiCodeModel(model, isFastServiceTier(serviceTier));
  if (selection === undefined) return err(fastModeRequiredError(model, 'service_tier'));
  return ok(selection);
};

export const createSelectKimiCodeModelStage = <Op extends KimiCodeOp>(
  op: Op,
): Step<KimiCodeOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = kimiCodeOpSpaces[op] as KimiCodeOpSpace<Op>;
  const billable = op !== 'anthropicMessagesCountTokens';

  return space.stage.step({
    name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:select-model`,
    request: {
      needs: {
        model: required,
        payload: required,
      },
      provides: {
        'kimi.modelId': required,
        'kimi.lane': required,
      },
    },
    response: {
      needs: {
        response: required,
      },
      provides: {
        usageModelKey: optional,
      },
    },
    shortCircuit: {
      'http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const selection = op === 'openaiChatCompletions' || op === 'openaiResponses'
        ? selectOpenAIModel(
            req.model,
            (req.payload as UpstreamRequest<'openaiChatCompletions' | 'openaiResponses'>['payload']).service_tier,
          )
        : selectMessagesModel(
            req.model,
            (req.payload as UpstreamRequest<'anthropicMessages' | 'anthropicMessagesCountTokens'>['payload']).body.speed,
          );

      if (!selection.ok) {
        return {
          'http.head': null,
          response: err(selection.error),
        };
      }

      const { modelId, lane } = selection.value;
      const res = await scope.next({
        ...req,
        'kimi.modelId': modelId,
        'kimi.lane': lane,
      });

      if (billable && modelId !== req.model.upstreamModelId && res.response.ok) {
        return {
          ...res,
          usageModelKey: modelId,
        };
      }
      return res;
    },
  });
};
