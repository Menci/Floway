import { rawModelFor } from '../models.ts';
import {
  copilotAnthropicMessagesCountTokensPipeline,
  copilotAnthropicMessagesPipeline,
} from './chat/anthropic-messages/pipeline.ts';
import { copilotOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/pipeline.ts';
import {
  copilotOpenAIResponsesCompactPipeline,
  copilotOpenAIResponsesPipeline,
} from './chat/openai-responses/pipeline.ts';
import { copilotBaseHeadersStage } from './common/stages/base-headers.ts';
import { createCopilotDialStage, type PrepareCopilotRequest } from './common/stages/dial.ts';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import {
  encodeJsonBody,
  httpTerminal,
  serializeOpenAIImagesEditsBody,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamPipelines,
} from '@floway-dev/upstream';

const copilotOpenAIEmbeddingsBody = (
  payload: OpenAIEmbeddingsPayload,
  model: string,
): Record<string, unknown> => {
  const { model: _ignored, ...rest } = payload;
  if (typeof rest.input !== 'string') return { ...rest, model };

  // OpenAI-compatible clients may send scalar string input, but Copilot's
  // upstream /embeddings endpoint returns 400 unless text input is wrapped
  // as an array.
  // References:
  // https://platform.openai.com/docs/api-reference/embeddings/create
  // https://github.com/ericc-ch/copilot-api/blob/0ea08febdd7e3e055b03dd298bf57e669500b5c1/src/services/copilot/create-embeddings.ts#L19-L21
  // https://github.com/BerriAI/litellm/blob/c8fb77f119ad69a80f5fde088efd3a1aa77f458b/litellm/proxy/proxy_server.py#L7826-L7839
  return { ...rest, input: [rest.input], model };
};

const composeStandardCopilotPipeline = <Op extends UpstreamOperation>(
  name: string,
  op: Op,
  prepare: PrepareCopilotRequest<Op>,
): UpstreamPipeline<Op> => upstreamOperationFacts<Op>().compose(name, {
  entry: upstreamEntrySlots<Op>(),
  exit: upstreamExitSlots<Op>(),
  stages: [
    copilotBaseHeadersStage,
    createCopilotDialStage<Op>({
      name: `${name}:dial`,
      op,
      prepare,
    }),
  ],
  ending: httpTerminal,
});

const copilotOpenAIEmbeddingsPipeline = composeStandardCopilotPipeline(
  'copilot:openai-embeddings',
  'openaiEmbeddings',
  facts => {
    const rawModel = rawModelFor(facts.model, 'openaiEmbeddings');
    return {
      ok: true,
      value: {
        path: '/embeddings',
        headers: facts['http.headers'],
        contentType: 'application/json',
        body: encodeJsonBody(copilotOpenAIEmbeddingsBody(facts.payload, rawModel.id)),
        usageModelKey: rawModel.id,
      },
    };
  },
);

// Copilot's image endpoints advertise `/v1/...` paths and only answer there.
const copilotOpenAIImagesGenerationsPipeline = composeStandardCopilotPipeline(
  'copilot:openai-images-generations',
  'openaiImagesGenerations',
  facts => {
    const rawModel = rawModelFor(facts.model, 'openaiImagesGenerations');
    const { model: _ignored, ...wireBody } = facts.payload;
    return {
      ok: true,
      value: {
        path: '/v1/images/generations',
        headers: facts['http.headers'],
        contentType: 'application/json',
        body: encodeJsonBody({ ...wireBody, model: rawModel.id }),
        usageModelKey: rawModel.id,
      },
    };
  },
);

const copilotOpenAIImagesEditsPipeline = composeStandardCopilotPipeline(
  'copilot:openai-images-edits',
  'openaiImagesEdits',
  facts => {
    const rawModel = rawModelFor(facts.model, 'openaiImagesEdits');
    const encoded = serializeOpenAIImagesEditsBody(facts.payload, rawModel.id);
    return {
      ok: true,
      value: {
        path: '/v1/images/edits',
        headers: facts['http.headers'],
        contentType: encoded.contentType,
        body: encoded.body,
        usageModelKey: rawModel.id,
      },
    };
  },
);

const copilotDecisionPipeline = composeStandardCopilotPipeline(
  'copilot:decision',
  'decision',
  facts => {
    const target = facts.model.decisionTarget;
    if (target === undefined) throw new Error(`Decision model ${facts.model.id} has no outbound target`);
    const rawModel = rawModelFor(facts.model, 'decision');
    const body = serializeDecisionRequest(target.protocol, rawModel.id, facts.payload);
    return {
      ok: true,
      value: {
        path: target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
        headers: facts['http.headers'],
        contentType: 'application/json',
        body: encodeJsonBody(body),
        usageModelKey: rawModel.id,
      },
    };
  },
);

export const copilotPipelines: UpstreamPipelines = {
  openaiChatCompletions: copilotOpenAIChatCompletionsPipeline,
  openaiResponses: copilotOpenAIResponsesPipeline,
  openaiResponsesCompact: copilotOpenAIResponsesCompactPipeline,
  anthropicMessages: copilotAnthropicMessagesPipeline,
  anthropicMessagesCountTokens: copilotAnthropicMessagesCountTokensPipeline,
  openaiEmbeddings: copilotOpenAIEmbeddingsPipeline,
  openaiImagesGenerations: copilotOpenAIImagesGenerationsPipeline,
  openaiImagesEdits: copilotOpenAIImagesEditsPipeline,
  decision: copilotDecisionPipeline,
};
