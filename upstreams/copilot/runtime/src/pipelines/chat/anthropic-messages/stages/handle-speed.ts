import { copilotModelSupportsFastVariant } from '../../../../model-selection.ts';
import { rawModelsForEndpoint } from '../../../../models.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  type Err,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  operationOk,
  protocolError,
  type ProtocolError,
  type ProtocolOperationError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Fast Mode is a strict contract on Anthropic Messages: reject with HTTP 400
// prior to variant selection, image compression, or token exchange when the
// family lacks an `anthropicMessages`-capable `-fast` variant, preserve
// `payload.speed` for downstream variant selection and wire stripping, and
// stamp `usage.speed: 'fast'` onto `message_start` on return.
// https://docs.claude.com/en/build-with-claude/fast-mode
export const copilotAnthropicMessagesHandleSpeedStage = defineStep({
  name: 'copilot:anthropic-messages:handle-speed',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
  },
  shortCircuit: {
    response: required<Err<ProtocolOperationError<'anthropicMessages'>>>(),
  },
  execute: async (req, scope) => {
    const candidates = rawModelsForEndpoint(req.model, 'anthropicMessages');
    if (candidates.length === 0) {
      throw new Error(`Copilot upstream exposed anthropicMessages for ${req.model.id}, but no raw variant supports that endpoint`);
    }

    const stampFast = req.payload.speed === 'fast';
    if (stampFast && !copilotModelSupportsFastVariant(candidates)) {
      return {
        response: protocolError<ProtocolError<'anthropicMessages'>>(400, {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `'${req.model.id}' does not support the \`speed\` parameter.`,
          },
        }),
      };
    }

    const res = await scope.next(req);
    if (!stampFast || !res.response.ok) return res;

    const { head, body } = res.response.value;
    const stamped = createStream(scope, producer => (async function* () {
      const reader = producer.open(body);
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
    })(), { moveResources: [body] });

    return {
      ...res,
      response: operationOk(head, stamped),
    };
  },
});
