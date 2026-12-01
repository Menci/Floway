import { CHATGPT_ALPHA_SEARCH_PATH } from '../../../../constants.ts';
import { uuidV7 } from '../../../../ids.ts';
import { chatgptFactsFor, type ChatGPTAuthFact } from '../../../common/facts.ts';
import { formatError, HTTP_ERROR_BODY_BYTES } from '../../../common/lib/error.ts';
import { codexRequest, incomingHeaders, stringField, trimHeader } from '../../../common/lib/request.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import {
  httpDialError,
  parseUpstreamResult,
  type ProtocolError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
} from '@floway-dev/upstream';

const SEARCH_BODY_BYTES = 16 * 1024 * 1024;

const { defineStage } = chatgptFactsFor<'alphaSearch'>();

export const alphaSearchDial = defineStage({
  name: 'chatgpt.alphaSearch.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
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
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
      consumes: ['http.error', 'chatgpt.error'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, ...rest } = facts;
      const id = stringField(payload, 'id') ?? uuidV7();
      const turnMetadata = trimHeader(incomingHeaders(rest['http.headers']), 'x-codex-turn-metadata');
      return {
        ...rest,
        ...codexRequest(
          CHATGPT_ALPHA_SEARCH_PATH,
          'application/json',
          { ...payload, model: rest.model.id, id },
          {
            installationId: rest['chatgpt.auth'].installationId,
            sessionId: id,
            threadId: id,
            clientRequestId: id,
            turnId: uuidV7(),
            windowId: `${id}:0`,
          },
          turnMetadata,
          false,
        ),
      };
    },
    response: async back => {
      const { 'http.error': failure, 'chatgpt.error': authError, ...answer } = back;
      if (authError !== undefined) return { ...answer, http: answer.http, outcome: authError };
      if (failure !== undefined) return { ...answer, http: null, outcome: httpDialError(failure, formatError) };
      if (answer.http === null) throw new Error('Expected ChatGPT HTTP response headers or a dial error');
      const parsed = await parseUpstreamResult(answer.http, scope, bytes => ({ ok: true, value: bytes }), formatError, {
        maxResultBodyBytes: SEARCH_BODY_BYTES,
        maxErrorBodyBytes: HTTP_ERROR_BODY_BYTES,
      });
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});
