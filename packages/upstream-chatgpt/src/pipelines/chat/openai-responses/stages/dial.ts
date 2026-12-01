import { CHATGPT_OPENAI_RESPONSES_PATH } from '../../../../constants.ts';
import type { ChatGPTResponsesLiteRequest } from '../../../../responses-lite.ts';
import type { ChatGPTAuthFact } from '../../../common/facts.ts';
import { formatError, HTTP_ERROR_BODY_BYTES } from '../../../common/lib/error.ts';
import { codexRequest, incomingHeaders } from '../../../common/lib/request.ts';
import {
  prepareChatGPTResponsesRequest,
  withDefaultInstructions,
  withoutUnsupportedFields,
} from '../../common/lib/responses-request.ts';
import { openAIResponsesFacts } from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import {
  httpDialError,
  parseUpstreamStream,
  type ProtocolError,
  type ProtocolStream,
  type UpstreamEvent,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
} from '@floway-dev/upstream';

const { defineStage } = openAIResponsesFacts;

export const openAIResponsesDial = defineStage({
  name: 'chatgpt.openaiResponses.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponses'>>(),
        'chatgpt.auth': required<ChatGPTAuthFact>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'chatgpt.responsesLite.movedFields': required<ChatGPTResponsesLiteRequest['movedFields']>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        'chatgpt.error': optional<ProtocolError>(),
        'chatgpt.openaiResponses.stream': optional<ProtocolStream<UpstreamEvent<'openaiResponses'>>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      consumes: ['http.error', 'chatgpt.error', 'chatgpt.openaiResponses.stream'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, ...rest } = facts;
      const body = withoutUnsupportedFields(withDefaultInstructions(payload, rest.model));
      const prepared = prepareChatGPTResponsesRequest({
        body,
        headers: incomingHeaders(rest['http.headers']),
        model: rest.model,
        installationId: rest['chatgpt.auth'].installationId,
      }, 'generate');
      return {
        ...rest,
        ...codexRequest(
          CHATGPT_OPENAI_RESPONSES_PATH,
          'text/event-stream',
          prepared.body,
          prepared.identity,
          prepared.turnMetadataJson.header,
          prepared.responsesLite,
        ),
        'chatgpt.responsesLite.movedFields': prepared.movedFields,
      };
    },
    response: async back => {
      const {
        'http.error': failure,
        'chatgpt.error': authError,
        'chatgpt.openaiResponses.stream': stream,
        ...answer
      } = back;
      if (authError !== undefined) return { ...answer, http: answer.http, outcome: authError };
      if (failure !== undefined) return { ...answer, http: null, outcome: httpDialError(failure, formatError) };
      if (answer.http === null) throw new Error('Expected ChatGPT HTTP response headers or a dial error');
      if (stream !== undefined) return { ...answer, http: answer.http, outcome: stream };
      const parsed = await parseUpstreamStream(answer.http, scope, decodeOpenAIResponsesStream, formatError, HTTP_ERROR_BODY_BYTES);
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});
