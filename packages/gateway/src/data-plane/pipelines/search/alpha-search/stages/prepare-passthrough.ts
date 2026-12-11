import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  resolvePassthroughCandidates,
  searchModelNotFoundError,
} from '../lib/passthrough.ts';
import {
  defineStep,
  filterHeaders,
  required,
  service,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  ProtocolOperationError,
  ProtocolResponse,
} from '@floway-dev/upstream';

// Shared passthrough preparation for both the HTTP passthrough branch and the
// hosted web-search sub-request entry: resolves the private passthrough model,
// keeps strictly `x-codex-turn-metadata`, and strips caller `model`.
export const prepareAlphaSearchPassthroughStage = defineStep({
  name: 'gateway:alpha-search:prepare-passthrough',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<HttpHeaders>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
    provides: {
      'inbound.http.headers': required<HttpHeaders>(),
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<ProtocolResponse<'alphaSearch'>, ProtocolOperationError<'alphaSearch'>>>(),
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    const candidates = await resolvePassthroughCandidates(
      webSearchConfig.passthroughOpenAiSearch,
      scope.services,
    );
    if (candidates.length === 0) {
      scope.services.dump?.error('gateway');
      return searchModelNotFoundError();
    }

    const forwardedHeaders = filterHeaders(
      req['inbound.http.headers'],
      name => name.toLowerCase() === 'x-codex-turn-metadata',
    );
    const { model: _callerModel, ...request } = req.payload;
    return await scope.next({
      ...req,
      'inbound.http.headers': forwardedHeaders,
      candidates,
      payload: request,
    });
  },
});
