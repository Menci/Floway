import { enumerateModelCandidates, type ModelCandidate } from '../../../../models/resolution.ts';
import type { GatewayAuth } from '../../../common/facts.ts';
import { alphaSearchOperationFacts } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const searchModelNotFoundOutcome = (): UpstreamOutcome<'alphaSearch'> => ({
  kind: 'error',
  error: {
    source: 'local',
    status: 404,
    body: {
      error: {
        message: 'Search model not found.',
        type: 'api_error',
      },
    },
  },
});

export const alphaSearchResolveCandidateStage = alphaSearchOperationFacts.defineStage({
  name: 'alpha-search:resolve-candidate',
  through: {
    request: {
      needs: {
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        upstreamId: required<string>(),
        payload: required<JsonObject>(),
      },
      provides: {
        candidate: required<ModelCandidate>(),
        payload: required<JsonObject>(),
      },
      consumes: ['upstreamId'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    },
  },
  execute: async (facts, scope) => {
    const allowedUpstreams = facts.auth.apiKey.upstreamIds;
    if (allowedUpstreams !== null && !allowedUpstreams.includes(facts.upstreamId)) {
      return { http: null, outcome: searchModelNotFoundOutcome() };
    }

    const { candidates } = await enumerateModelCandidates({
      repo: scope.services.gatewayRepo,
      subject: facts.auth.user,
      upstreamIds: [facts.upstreamId],
      randomizeUpstreams: false,
      model: facts.requestedModel,
      kind: 'chat',
    });

    const candidate = candidates.find(value => value.upstream.id === facts.upstreamId);
    if (candidate === undefined) {
      return { http: null, outcome: searchModelNotFoundOutcome() };
    }

    if (scope.services.plugins[candidate.upstream.kind]?.pipelines.alphaSearch === undefined) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: {
            source: 'local',
            status: 400,
            body: {
              error: {
                message: 'Selected upstream does not support OpenAI search passthrough.',
                type: 'api_error',
              },
            },
          },
        },
      };
    }

    const { upstreamId: _upstreamId, payload, ...rest } = facts;
    const { model: _callerModel, ...requestPayload } = payload;
    return await scope.next({
      ...rest,
      candidate,
      payload: requestPayload,
    });
  },
});
