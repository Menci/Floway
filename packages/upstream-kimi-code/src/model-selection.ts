import { err, ok, type Result } from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import { FAST_SERVICE_TIER, isFastServiceTier, type OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { HttpResponseHead, OperationError, UpstreamModel } from '@floway-dev/upstream';

export interface KimiCodeUpstreamData {
  standardModelId?: string;
  fastModelId?: string;
}

export type KimiCodeLane = 'fast' | 'standard';

export interface KimiCodeModelSelection {
  readonly modelId: string;
  readonly lane: KimiCodeLane;
}

export interface KimiCodeSelectionRejection<TProtocolError> {
  readonly 'outbound.http.head': Result<HttpResponseHead, never>;
  readonly response: Result<never, OperationError<TProtocolError>>;
}

export const selectKimiCodeModel = (
  model: UpstreamModel,
  fast: boolean,
): KimiCodeModelSelection | undefined => {
  const lanes = model.upstreamData as KimiCodeUpstreamData;
  if (fast && lanes.fastModelId !== undefined) return { modelId: lanes.fastModelId, lane: 'fast' };
  return lanes.standardModelId === undefined ? undefined : { modelId: lanes.standardModelId, lane: 'standard' };
};

const badRequest = <TProtocolError>(error: TProtocolError): KimiCodeSelectionRejection<TProtocolError> => ({
  'outbound.http.head': ok({ status: 400, headers: [] }),
  response: err({ kind: 'protocol', error }),
});

const fastModeRequiredMessage = (model: UpstreamModel, field: 'service_tier' | 'speed'): string =>
  `'${model.id}' is only available with fast mode selected; set \`${field}: "${field === 'speed' ? 'fast' : FAST_SERVICE_TIER}"\`.`;

export const selectKimiCodeOpenAIModel = (
  model: UpstreamModel,
  serviceTier: string | null | undefined,
): Result<KimiCodeModelSelection, KimiCodeSelectionRejection<OpenAIErrorBody>> => {
  const selection = selectKimiCodeModel(model, isFastServiceTier(serviceTier));
  if (selection === undefined) {
    return err(badRequest<OpenAIErrorBody>({
      error: {
        type: 'invalid_request_error',
        message: fastModeRequiredMessage(model, 'service_tier'),
      },
    }));
  }
  return ok(selection);
};

export const selectKimiCodeMessagesModel = (
  model: UpstreamModel,
  speed: unknown,
): Result<KimiCodeModelSelection, KimiCodeSelectionRejection<AnthropicErrorBody>> => {
  // Anthropic generally rejects fast requests on unsupported models, with a
  // documented exception. We reject them here; OpenAI permits a standard-speed
  // response carrying the selected tier.
  // https://platform.claude.com/docs/en/build-with-claude/fast-mode
  // https://developers.openai.com/api/docs/guides/priority-processing
  const selection = selectKimiCodeModel(model, speed === 'fast');
  if (speed === 'fast' && selection?.lane !== 'fast') {
    return err(badRequest<AnthropicErrorBody>({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: `'${model.id}' does not support fast mode; omit \`speed\` or set \`speed: "standard"\`.`,
      },
    }));
  }
  if (selection === undefined) {
    return err(badRequest<AnthropicErrorBody>({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: fastModeRequiredMessage(model, 'speed'),
      },
    }));
  }
  return ok(selection);
};
