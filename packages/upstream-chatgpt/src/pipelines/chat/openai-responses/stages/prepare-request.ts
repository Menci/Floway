import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
  CHATGPT_OPENAI_RESPONSES_PATH,
  CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY,
} from '../../../../constants.ts';
import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  encodeChatGPTResponsesLiteRequest,
  projectMovedChatGPTResponsesFields,
  type ChatGPTResponsesBody,
  type ChatGPTResponsesLiteRequest,
} from '../../../../responses-lite.ts';
import { restoreChatGPTResponsesOutput } from '../../../../responses-output.ts';
import {
  buildChatGPTClientMetadata,
  buildChatGPTRequestIdentity,
  buildChatGPTTurnMetadataJson,
  buildCodexWireHeaders,
  callerTurnMetadata,
  CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA,
  clientChatGPTClientMetadata,
  IDENTITY_MIRRORED_CLIENT_METADATA_KEYS,
  readChatGPTActiveAccount,
  type ChatGPTRequestIdentity,
  type ChatGPTTurnMetadataOptions,
} from '../../../common/lib/codex-request.ts';
import { ok, optional, required, transformStream, type HttpHeaders, type Step, type Stream } from '@floway-dev/pipeline';
import { toCompactPayloadShape, type OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  upstreamOpSpaces,
  type HttpRequestBody,
  type UpstreamModel,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

type ChatGPTResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

// Codex's private compact endpoint accepts these create-only fields in addition
// to the public compact payload. Encode before projecting so tool and
// instruction carriers reach the wire.
// https://github.com/openai/codex/blob/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/core/src/client.rs#L651-L678
const CHATGPT_COMPACT_EXTENSION_FIELDS = ['tools', 'parallel_tool_calls', 'reasoning', 'text'] as const;

const buildChatGPTOpenAIResponsesBody = (
  wire: ChatGPTResponsesBody,
  modelKey: string,
  identity: ChatGPTRequestIdentity,
  turnMetadataJson: string,
): Record<string, unknown> => {
  const callerExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(clientChatGPTClientMetadata(wire))) {
    if (!IDENTITY_MIRRORED_CLIENT_METADATA_KEYS.has(k)) callerExtras[k] = v;
  }
  const body: Record<string, unknown> = {
    ...wire,
    model: modelKey,
    store: false,
    stream: true,
    client_metadata: {
      ...buildChatGPTClientMetadata(identity, turnMetadataJson),
      ...callerExtras,
    },
  };
  if (body.prompt_cache_key === undefined) body.prompt_cache_key = identity.threadId;
  return body;
};

const buildChatGPTOpenAIResponsesCompactBody = (
  wire: ChatGPTResponsesBody,
  modelKey: string,
): Record<string, unknown> => {
  const body: Record<string, unknown> = { ...toCompactPayloadShape(wire), model: modelKey };
  for (const field of CHATGPT_COMPACT_EXTENSION_FIELDS) {
    const value = wire[field];
    if (value !== undefined) body[field] = value;
  }
  return body;
};

interface PreparedChatGPTResponsesWire {
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
  readonly movedFields: ChatGPTResponsesLiteRequest['movedFields'];
}

const prepareChatGPTResponsesWire = (args: {
  readonly op: ChatGPTResponsesOp;
  readonly payload: ChatGPTResponsesBody;
  readonly headers: HttpHeaders;
  readonly model: UpstreamModel;
  readonly openaiDeviceId: string;
}): PreparedChatGPTResponsesWire => {
  const { op, payload, headers, model, openaiDeviceId } = args;
  const action = op === 'openaiResponsesCompact' ? 'compact' : 'generate';

  const clientMetadata = { ...clientChatGPTClientMetadata(payload) };
  delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
  const clientTurnMetadata = callerTurnMetadata(headers, clientMetadata);
  const identity = buildChatGPTRequestIdentity({
    headers,
    openaiDeviceId,
    input: payload.input,
    instructions: payload.instructions,
    clientMetadata,
    clientTurnMetadata,
  });

  const metadata: ChatGPTTurnMetadataOptions = action === 'compact'
    ? { requestKind: 'compaction' }
    : payload.input.some(item => item.type === 'compaction_trigger')
      ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
      : { requestKind: 'turn' };

  const turnMetadataJson = buildChatGPTTurnMetadataJson(identity, metadata, clientTurnMetadata);
  const standard = { ...payload, client_metadata: clientMetadata } as ChatGPTResponsesBody;
  const responsesLite = chatgptModelUsesResponsesLite(model);
  const encoded = responsesLite ? encodeChatGPTResponsesLiteRequest(standard, identity.threadId) : undefined;
  const wire = encoded?.body ?? standard;

  const wireBody = action === 'compact'
    ? buildChatGPTOpenAIResponsesCompactBody(wire, model.id)
    : buildChatGPTOpenAIResponsesBody(wire, model.id, identity, turnMetadataJson.body);

  return {
    url: `${CHATGPT_BACKEND_BASE}${action === 'compact' ? CHATGPT_OPENAI_RESPONSES_COMPACT_PATH : CHATGPT_OPENAI_RESPONSES_PATH}`,
    headers: buildCodexWireHeaders({
      accept: action === 'compact' ? 'application/json' : 'text/event-stream',
      identity,
      turnMetadataJson: turnMetadataJson.header,
      responsesLite,
    }),
    body: { kind: 'json', value: wireBody },
    movedFields: encoded?.movedFields ?? {},
  };
};

// Prepares Codex Responses / Compact wire body and headers once above
// `authenticate-and-retry` so a 401 retry reuses the exact body payload and
// request identity. On streaming Responses success, wraps the event stream to
// restore Lite-moved fields and recover terminal output omissions.
export const createPrepareChatGPTResponsesRequestStage = <Op extends ChatGPTResponsesOp>(
  op: Op,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op];

  return space.stage.step({
    name: `chatgpt:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_PIPELINE_REQUEST,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        'http.head': required,
        response: required,
      },
      provides: {
        response: required,
        usageModelKey: optional,
      },
    },
    execute: async (req, scope) => {
      const { account } = await readChatGPTActiveAccount(scope.services.repo.upstreams, req.upstream);
      const { model: _ignored, ...payloadBody } = req.payload as unknown as ChatGPTResponsesBody & { model?: unknown };
      const prepared = prepareChatGPTResponsesWire({
        op,
        payload: payloadBody,
        headers: req['http.headers'],
        model: req.model,
        openaiDeviceId: account.openaiDeviceId,
      });

      const res = await scope.next({
        ...req,
        'http.url': prepared.url,
        'http.method': 'POST',
        'http.headers': prepared.headers,
        'http.body': prepared.body,
      });

      let response = res.response;
      if (op === 'openaiResponses' && response.ok) {
        const stream = response.value as Stream<OpenAIResponsesStreamEventEx, UpstreamStreamError>;
        const hasMovedFields = Object.keys(prepared.movedFields).length > 0;
        const wrapped = transformStream(scope, stream, reader => (async function* () {
          try {
            const projected = hasMovedFields
              ? projectMovedChatGPTResponsesFields(reader, prepared.movedFields)
              : reader;
            for await (const item of restoreChatGPTResponsesOutput(projected)) {
              yield item;
              if (!item.ok) return;
            }
          } finally {
            reader.discard();
          }
        })());
        response = ok(wrapped) as UpstreamResponse<Op>['response'];
      }

      const dispatchedModelKey = req.model.id;
      const emitUsageModelKey = dispatchedModelKey !== req.model.upstreamModelId && response.ok;
      return {
        ...res,
        response,
        ...(emitUsageModelKey ? { usageModelKey: dispatchedModelKey } : {}),
      };
    },
  });
};
