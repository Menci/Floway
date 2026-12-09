import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  resolvePassthroughCandidates,
  searchModelNotFoundError,
} from '../lib/passthrough.ts';
import {
  defineStep,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const resolveAlphaSearchSubRequestStage = defineStep({
  name: 'gateway:alpha-search:resolve-sub-request',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<OpenAIAlphaSearchPayload>(),
    },
    provides: {
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'alphaSearch'>, UpstreamOperationError<'alphaSearch'>>>(),
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    const candidates = await resolvePassthroughCandidates(
      webSearchConfig.passthroughOpenAiSearch,
      scope.services,
    );
    if (candidates.length === 0) {
      return searchModelNotFoundError();
    }

    const { model: _callerModel, ...request } = req.payload;
    return await scope.next({
      ...req,
      candidates,
      payload: request,
    });
  },
});
