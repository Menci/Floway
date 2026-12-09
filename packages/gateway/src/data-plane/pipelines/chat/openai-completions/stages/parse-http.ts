import { gatewayHttpSpaces } from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject, openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

export const parseOpenAICompletionsHttpStage = gatewayHttpSpaces.openaiCompletions.stage.step({
  name: 'gateway:openai-completions:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      delivery: required,
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'inbound.http.head': required,
    'inbound.http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'inbound.http.url': _url,
      'inbound.http.method': _method,
      'inbound.http.body': rawBody,
      ...rest
    } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'inbound.http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'inbound.http.body': { kind: 'json' as const, value: openaiErrorBody(message) },
      };
    };

    if (rawBody.kind !== 'json') {
      return invalid('OpenAI Completions request body must be valid JSON.');
    }
    if (!isJsonObject(rawBody.value)) {
      return invalid('OpenAI Completions request body must be an object.');
    }
    const body = rawBody.value;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Completions request body must include a model string.');
    }
    const { model, ...bodyWithoutModel } = body;

    const wantsStream = bodyWithoutModel.stream === true;
    const streamOptions = bodyWithoutModel.stream_options as { include_usage?: unknown } | null | undefined;
    const includeUsageChunk = streamOptions?.include_usage === true;

    // For streaming requests, force `stream_options.include_usage: true` upstream
    // so billing always receives the usage chunk while preserving sibling keys;
    // `encode-http` strips the usage-only chunk when the client omitted it.
    const payload: OpenAICompletionsPayload = wantsStream
      ? {
          ...bodyWithoutModel,
          stream_options: { ...(streamOptions ?? {}), include_usage: true },
        }
      : bodyWithoutModel;

    return await scope.next({
      ...rest,
      delivery: { includeUsageChunk },
      modelId: model,
      payload,
    });
  },
});
