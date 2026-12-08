import { buildCopilotHeaders, resolveCopilotToken } from '../auth.ts';
import { rawModelFor } from '../models.ts';
import {
  copilotAnthropicMessagesCountTokensPipeline,
  copilotAnthropicMessagesPipeline,
} from './chat/anthropic-messages/index.ts';
import { copilotOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/index.ts';
import {
  copilotOpenAIResponsesCompactPipeline,
  copilotOpenAIResponsesPipeline,
} from './chat/openai-responses/index.ts';
import { copilotQuotaCaptureStage, parseCopilotSnapshotAuth } from './dispatch.ts';
import { err, ok } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import {
  composeUpstreamPipeline,
  encodeJsonBody,
  serializeOpenAIImagesEditsRequest,
  type ComposeUpstreamPipelineOptions,
  type PreparedUpstreamHttpRequest,
  type UpstreamContextStreamDecoder,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamPipeline,
  type UpstreamPipelineEntry,
  type UpstreamPipelineMap,
  type UpstreamPrepareScope,
  type UpstreamRequestPayload,
  type UpstreamServices,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

const copilotOpenAIEmbeddingsBody = (body: OpenAIEmbeddingsPayload): OpenAIEmbeddingsPayload => {
  if (typeof body.input !== 'string') return body;

  // OpenAI-compatible clients may send scalar string input, but Copilot's
  // upstream /embeddings endpoint currently returns 400 unless text input is
  // wrapped as an array.
  // References:
  // https://platform.openai.com/docs/api-reference/embeddings/create
  // https://github.com/ericc-ch/copilot-api/blob/0ea08febdd7e3e055b03dd298bf57e669500b5c1/src/services/copilot/create-embeddings.ts#L19-L21
  // https://github.com/BerriAI/litellm/blob/c8fb77f119ad69a80f5fde088efd3a1aa77f458b/litellm/proxy/proxy_server.py#L7826-L7839
  return { ...body, input: [body.input] };
};

type StandardCopilotOpSpec<Op extends Exclude<UpstreamOp, 'anthropicMessagesCountTokens' | 'geminiGenerateContentCountTokens' | 'alphaSearch'>> = {
  readonly op: Op;
  readonly name: string;
  readonly serialize: (model: UpstreamModel, payload: UpstreamRequestPayload<Op>) => {
    readonly path: string;
    readonly rawModelId: string;
    readonly contentType: string;
    readonly body: Uint8Array;
  };
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly decode?: never }
  : { readonly decode: UpstreamContextStreamDecoder<Op> });

const composeCopilotStandardPipeline = <
  Op extends Exclude<UpstreamOp, 'anthropicMessagesCountTokens' | 'geminiGenerateContentCountTokens' | 'alphaSearch'>,
>(
  spec: StandardCopilotOpSpec<Op>,
): UpstreamPipeline<Op, UpstreamServices> =>
  composeUpstreamPipeline({
    op: spec.op,
    name: spec.name,
    before: [copilotQuotaCaptureStage],
    prepare: async (facts: UpstreamPipelineEntry<Op>, scope: UpstreamPrepareScope<UpstreamServices>) => {
      const serialized = spec.serialize(facts.model, facts.payload);
      const auth = parseCopilotSnapshotAuth(facts.upstream);
      const tokenResult = await resolveCopilotToken(
        auth,
        scope.services.fetcher(facts.upstream),
        scope.services.repo,
        scope.signal,
      );
      if (!tokenResult.ok) return err(tokenResult.error);

      const base = {
        url: `${tokenResult.value.baseUrl}${serialized.path}`,
        method: 'POST',
        headers: buildCopilotHeaders(tokenResult.value.token, serialized.contentType),
        body: serialized.body,
      };
      return ok((serialized.rawModelId !== facts.model.upstreamModelId
        ? { ...base, usageModelKey: serialized.rawModelId }
        : base) as PreparedUpstreamHttpRequest<Op>);
    },
    ...(spec.decode === undefined ? {} : { decode: spec.decode }),
  } as unknown as ComposeUpstreamPipelineOptions<Op, UpstreamServices>);

export const copilotPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: copilotOpenAIChatCompletionsPipeline,
  openaiResponses: copilotOpenAIResponsesPipeline,
  openaiResponsesCompact: copilotOpenAIResponsesCompactPipeline,
  anthropicMessages: copilotAnthropicMessagesPipeline,
  anthropicMessagesCountTokens: copilotAnthropicMessagesCountTokensPipeline,

  openaiEmbeddings: composeCopilotStandardPipeline({
    op: 'openaiEmbeddings',
    name: 'copilot:openai-embeddings',
    serialize: (model, payload) => {
      const rawModel = rawModelFor(model, 'openaiEmbeddings');
      return {
        path: '/embeddings',
        rawModelId: rawModel.id,
        contentType: 'application/json',
        body: encodeJsonBody({ ...copilotOpenAIEmbeddingsBody(payload), model: rawModel.id }),
      };
    },
  }),

  // The image endpoints advertise `/v1/...` paths and only answer there: the
  // unprefixed `/images/edits` returns a bare `404 page not found`.
  openaiImagesGenerations: composeCopilotStandardPipeline({
    op: 'openaiImagesGenerations',
    name: 'copilot:openai-images-generations',
    serialize: (model, payload) => {
      const rawModel = rawModelFor(model, 'openaiImagesGenerations');
      return {
        path: '/v1/images/generations',
        rawModelId: rawModel.id,
        contentType: 'application/json',
        body: encodeJsonBody({ ...payload, model: rawModel.id }),
      };
    },
    decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
  }),

  openaiImagesEdits: composeCopilotStandardPipeline({
    op: 'openaiImagesEdits',
    name: 'copilot:openai-images-edits',
    serialize: (model, payload) => {
      const rawModel = rawModelFor(model, 'openaiImagesEdits');
      // `serializeOpenAIImagesEditsRequest` yields multipart when every source
      // is an upload or an inlined data URL, and JSON references otherwise.
      // Copilot accepts both encodings. A `reference` source carrying a remote
      // URL is the one shape it refuses with
      // `400 external image URLs are not supported`; that response is relayed
      // to the caller unchanged rather than pre-empted here.
      const serialized = serializeOpenAIImagesEditsRequest(payload, rawModel.id);
      return {
        path: '/v1/images/edits',
        rawModelId: rawModel.id,
        contentType: serialized.contentType,
        body: serialized.body,
      };
    },
    decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
  }),

  // Copilot serves decision models at the path each one advertises in
  // `supported_endpoints` — `/v1/systemone` or `/v1/decisions` — and the body is
  // forwarded in that model's own dialect, unchanged.
  decision: composeCopilotStandardPipeline({
    op: 'decision',
    name: 'copilot:decision',
    serialize: (model, payload) => {
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const rawModel = rawModelFor(model, 'decision');
      const body = serializeDecisionRequest(target.protocol, rawModel.id, payload);
      return {
        path: target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
        rawModelId: rawModel.id,
        contentType: 'application/json',
        body: encodeJsonBody(body),
      };
    },
  }),
};
