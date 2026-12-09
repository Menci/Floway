import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  resolvePassthroughCandidates,
  searchModelNotFoundError,
} from '../lib/passthrough.ts';
import { err, optional, required } from '@floway-dev/pipeline';

export const resolveAlphaSearchSubRequestStage = gatewayCoreSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:resolve-sub-request',
  request: {
    needs: {
      payload: required,
    },
    provides: {
      candidates: required,
      payload: required,
    },
  },
  response: {
    needs: {
      'http.dialStartedAt': optional,
    },
    consumes: ['http.dialStartedAt'],
  },
  shortCircuit: {
    response: required,
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    const candidates = await resolvePassthroughCandidates(
      webSearchConfig.passthroughOpenAiSearch,
      scope.services,
    );
    if (candidates.length === 0) {
      return {
        response: err(searchModelNotFoundError()),
      };
    }

    const { model: _callerModel, ...request } = req.payload;
    const { 'http.dialStartedAt': _dialStartedAt, ...res } = await scope.next({
      ...req,
      candidates,
      payload: request,
    });
    return res;
  },
});
