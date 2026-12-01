import { CHATGPT_OPENAI_RESPONSES_COMPACT_PATH } from '../../../../constants.ts';
import { chatgptFactsFor, type ChatGPTAuthFact } from '../../../common/facts.ts';
import { formatError, HTTP_ERROR_BODY_BYTES } from '../../../common/lib/error.ts';
import { codexRequest, incomingHeaders } from '../../../common/lib/request.ts';
import {
  prepareChatGPTResponsesRequest,
  withDefaultInstructions,
  withoutUnsupportedFields,
} from '../../common/lib/responses-request.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesCompactionResult } from '@floway-dev/protocols/openai-responses';
import {
  httpDialError,
  parseJsonBody,
  parseUpstreamResult,
  type ProtocolError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
} from '@floway-dev/upstream';

const COMPACTION_BODY_BYTES = 16 * 1024 * 1024;

const { defineStage } = chatgptFactsFor<'openaiResponsesCompact'>();

export const openAIResponsesCompactDial = defineStage({
  name: 'chatgpt.openaiResponsesCompact.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
        'chatgpt.auth': required<ChatGPTAuthFact>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        'chatgpt.error': optional<ProtocolError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      consumes: ['http.error', 'chatgpt.error'],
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
      }, 'compact');
      return {
        ...rest,
        ...codexRequest(
          CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
          'application/json',
          prepared.body,
          prepared.identity,
          prepared.turnMetadataJson.header,
          prepared.responsesLite,
        ),
      };
    },
    response: async back => {
      const { 'http.error': failure, 'chatgpt.error': authError, ...answer } = back;
      if (authError !== undefined) return { ...answer, http: answer.http, outcome: authError };
      if (failure !== undefined) return { ...answer, http: null, outcome: httpDialError(failure, formatError) };
      if (answer.http === null) throw new Error('Expected ChatGPT HTTP response headers or a dial error');
      const parsed = await parseUpstreamResult(answer.http, scope, bytes => {
        const body = parseJsonBody(bytes);
        return body.ok ? decodeOpenAIResponsesCompactionResult(body.value) : body;
      }, formatError, { maxResultBodyBytes: COMPACTION_BODY_BYTES, maxErrorBodyBytes: HTTP_ERROR_BODY_BYTES });
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});
