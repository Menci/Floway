import { CONTEXT_1M_BETA, copilotModelSupportsFastVariant } from '../../../../model-selection.ts';
import { rawModelFor, rawModelsForEndpoint } from '../../../../models.ts';
import { dispatchCopilotHttp } from '../../../common/lib/dispatch.ts';
import { deriveAnthropicMessagesHeaders } from '../lib/headers.ts';
import {
  applyTopLevelCacheControl,
  compressAnthropicInlineImages,
  omitThinkingTextFromEvent,
  promoteAnthropicThinkingDisplay,
  rewriteAnthropicContextWindowError,
  stripCacheControlExtensions,
  stripEagerInputStreaming,
  stripKnownSpeed,
} from '../lib/payload.ts';
import { err, ok, optional, required, transformStream } from '@floway-dev/pipeline';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  upstreamOpSpace,
  type UpstreamOperationError,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesDispatchRequestStage = upstreamOpSpace('anthropicMessages').stage.step({
  name: 'copilot:anthropic-messages:dispatch-request',
  request: {
    needs: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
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
      'outbound.http.head': required,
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
    const candidates = rawModelsForEndpoint(req.model, 'anthropicMessages');
    if (candidates.length === 0) {
      throw new Error(`Copilot upstream exposed anthropicMessages for ${req.model.id}, but no raw variant supports that endpoint`);
    }

    // Fast Mode is a hard contract on Anthropic Messages: reject with HTTP 400
    // before token exchange or image work if no anthropicMessages-capable
    // `-fast` variant exists in this family.
    // https://docs.claude.com/en/build-with-claude/fast-mode
    if (req.payload.speed === 'fast' && !copilotModelSupportsFastVariant(candidates)) {
      return {
        'outbound.http.head': ok({ status: 400, headers: [] }),
        response: err<UpstreamOperationError<'anthropicMessages'>>({
          kind: 'protocol',
          error: {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: `'${req.model.id}' does not support the \`speed\` parameter.`,
            },
          },
        }),
      };
    }

    const rawModel = rawModelFor(req.model, 'anthropicMessages', {
      context1m: req.anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: req.payload.output_config?.effort ?? undefined,
      fast: req.payload.speed === 'fast',
    });

    const compressedBody = await compressAnthropicInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    );
    const { body: withoutSpeed, stampFast } = stripKnownSpeed(compressedBody);
    const { body: withThinking, shouldExposeOmitted } = promoteAnthropicThinkingDisplay(
      withoutSpeed,
      req.model.upstreamModelId,
    );
    const wireBody = stripEagerInputStreaming(
      stripCacheControlExtensions(applyTopLevelCacheControl(withThinking)),
    );

    const { identity, interactionType, extraHeaders } = await deriveAnthropicMessagesHeaders({
      upstreamModelId: req.model.upstreamModelId,
      preMutationPayload: req.payload,
      wireBody,
      anthropicBeta: req.anthropicBeta,
    });

    const res = await dispatchCopilotHttp({
      req,
      path: '/v1/messages',
      body: { kind: 'json', value: { ...wireBody, model: rawModel.id, stream: true } },
      wireModelId: rawModel.id,
      identity,
      ...(interactionType === undefined ? {} : { interactionType }),
      extraHeaders,
      next: scope.next,
      scope,
    });

    if (!res.response.ok) {
      const rewritten = rewriteAnthropicContextWindowError(res['outbound.http.head'], res.response.error);
      if (rewritten === null) return res;
      return {
        ...res,
        'outbound.http.head': rewritten.head,
        response: err(rewritten.error),
      };
    }

    if (!shouldExposeOmitted && !stampFast) return res;

    const transformed = transformStream(scope, res.response.value, reader => (async function* () {
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          let event = item.value;
          if (shouldExposeOmitted) {
            const omitted = omitThinkingTextFromEvent(event);
            if (omitted === undefined) continue;
            event = omitted;
          }
          if (stampFast && event.type === 'message_start') {
            event = {
              ...event,
              message: {
                ...event.message,
                usage: { ...event.message.usage, speed: 'fast' },
              },
            };
          }
          yield ok(event);
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: ok(transformed),
    };
  },
});
