import { copilotModelSupportsFastVariant } from '../../../../model-selection.ts';
import { rawModelsForEndpoint } from '../../../../models.ts';
import {
  carryResources,
  ok,
  optional,
  required,
  transformStream,
  type Step,
} from '@floway-dev/pipeline';
import {
  protocolErrorResponse,
  upstreamOpSpaces,
  type UpstreamProtocolError,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Fast Mode is a strict contract on Anthropic Messages: reject with HTTP 400
// prior to variant selection, image compression, or token exchange when the
// family lacks an `anthropicMessages`-capable `-fast` variant, preserve
// `payload.speed` for downstream variant selection and wire stripping, and
// stamp `usage.speed: 'fast'` onto `message_start` on return.
// https://docs.claude.com/en/build-with-claude/fast-mode
export const copilotAnthropicMessagesHandleSpeedStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:handle-speed',
  request: {
    needs: {
      model: required,
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
    response: required,
  },
  execute: async (req, scope) => {
    const candidates = rawModelsForEndpoint(req.model, 'anthropicMessages');
    if (candidates.length === 0) {
      throw new Error(`Copilot upstream exposed anthropicMessages for ${req.model.id}, but no raw variant supports that endpoint`);
    }

    const stampFast = req.payload.speed === 'fast';
    if (stampFast && !copilotModelSupportsFastVariant(candidates)) {
      return protocolErrorResponse<UpstreamProtocolError<'anthropicMessages'>>(400, {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `'${req.model.id}' does not support the \`speed\` parameter.`,
        },
      });
    }

    const res = await scope.next(req);
    if (!stampFast || !res.response.ok) return res;

    const stamped = transformStream(scope, res.response.value, reader => (async function* () {
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (event.type === 'message_start') {
            yield ok({
              ...event,
              message: {
                ...event.message,
                usage: { ...event.message.usage, speed: 'fast' as const },
              },
            });
          } else {
            yield item;
          }
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: carryResources(ok(stamped), stamped),
    };
  },
});
