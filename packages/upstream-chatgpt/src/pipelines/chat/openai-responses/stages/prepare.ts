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
import { optional, required, type HttpHeaders, type Stage } from '@floway-dev/pipeline';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  defineUpstreamOpFacts,
  encodeJsonBody,
  UPSTREAM_PIPELINE_ENTRY,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamRequestFacts,
  type UpstreamResponseFacts,
  type UpstreamServices,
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
  readonly body: Uint8Array;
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
    body: encodeJsonBody(wireBody),
    movedFields: encoded?.movedFields ?? {},
  };
};

// Prepares Codex Responses / Compact wire bytes and headers once above
// `auth-retry` so a 401 retry reuses the exact encoded bytes and request
// identity. On streaming Responses success, wraps the event stream to restore
// Lite-moved fields and recover terminal output omissions.
export const createPrepareChatGPTResponsesStage = <Op extends ChatGPTResponsesOp>(
  op: Op,
): Stage<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineUpstreamOpFacts<Op>();

  return space.defineStage({
    name: `chatgpt:${op}:prepare`,
    through: {
      request: {
        needs: UPSTREAM_PIPELINE_ENTRY,
        provides: {
          'http.url': required,
          'http.method': required,
          'http.headers': required,
          'http.body': required,
        },
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        provides: {
          outcome: required,
          usageModelKey: optional,
        },
      },
    },
    execute: async (facts, scope) => {
      const { account } = await readChatGPTActiveAccount(scope.services.repo.upstreams, facts.upstream);
      const { model: _ignored, ...payloadBody } = facts.payload as unknown as ChatGPTResponsesBody & { model?: unknown };
      const prepared = prepareChatGPTResponsesWire({
        op,
        payload: payloadBody,
        headers: facts['http.headers'],
        model: facts.model,
        openaiDeviceId: account.openaiDeviceId,
      });

      const answer = await scope.next({
        ...facts,
        'http.url': prepared.url,
        'http.method': 'POST',
        'http.headers': prepared.headers,
        'http.body': prepared.body,
      });

      let outcome: UpstreamOutcome<Op> = answer.outcome;
      if (op === 'openaiResponses' && outcome.kind === 'stream') {
        const hasMovedFields = Object.keys(prepared.movedFields).length > 0;
        const wrapped = scope.wrapStream(outcome.stream, cursor => (async function* () {
          try {
            const projected = hasMovedFields
              ? projectMovedChatGPTResponsesFields(cursor, prepared.movedFields)
              : cursor;
            for await (const item of restoreChatGPTResponsesOutput(projected)) {
              yield item;
              if (!item.ok) return;
            }
          } finally {
            cursor.discard();
          }
        })());
        outcome = { kind: 'stream', stream: wrapped } as UpstreamOutcome<Op>;
      }

      const dispatchedModelKey = facts.model.id;
      const emitUsageModelKey = dispatchedModelKey !== facts.model.upstreamModelId && outcome.kind !== 'error';
      return {
        ...answer,
        outcome,
        ...(emitUsageModelKey ? { usageModelKey: dispatchedModelKey } : {}),
      };
    },
  });
};
