import { resolveModelCandidates } from '../../../../../upstreams/resolution.ts';
import type { CandidateEntry } from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { defineFacts, required } from '@floway-dev/pipeline';
import { toUpstreamModelSnapshot, toUpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = defineFacts<
  {
    requestedModel: string;
    candidates: readonly CandidateEntry[];
    modelExists: boolean;
  },
  object,
  Pick<GatewayServices, 'repo' | 'auth'>
>();

export const discoverChatCandidates = defineStage({
  name: 'chat.discover-candidates',
  through: {
    request: {
      needs: {
        requestedModel: required<string>(),
      },
      provides: {
        candidates: required<readonly CandidateEntry[]>(),
        modelExists: required<boolean>(),
      },
      consumes: [],
    },
    response: {
      needs: {},
      provides: {},
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { apiKey, subject } = scope.services.auth;
    const resolved = await resolveModelCandidates({
      subject,
      upstreamIds: apiKey.upstreamIds,
      randomizeUpstreams: apiKey.randomizeUpstreams,
      model: facts.requestedModel,
      kind: 'chat',
      repo: scope.services.repo,
    });
    const candidates: readonly CandidateEntry[] = resolved.candidates.map(({ upstream, model, rules }) => ({
      upstream: toUpstreamSnapshot(upstream),
      model: toUpstreamModelSnapshot(model),
      ...(rules === undefined ? {} : { rules }),
    }));
    return await scope.next({
      ...facts,
      candidates,
      modelExists: resolved.sawModel,
    });
  },
});
