import { resolveModelCandidates } from '../../../../upstreams/resolution.ts';
import { gatewayFactsFor, type CandidateEntry } from '../facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';
import {
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  type ProtocolError,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
} from '@floway-dev/upstream';

export interface DiscoverCandidatesEmptyContext<Op extends UpstreamOperation> {
  readonly requestedModel: string;
  readonly payload: UpstreamPayload<Op>;
  readonly exists: boolean;
  readonly incompatibilities: readonly string[];
}

export interface DiscoverCandidatesOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly kind: ModelKind;
  readonly upstreamId?: (payload: UpstreamPayload<Op>) => string | undefined;
  readonly supports: (candidate: CandidateEntry, payload: UpstreamPayload<Op>) => boolean;
  readonly incompatibility?: (candidate: CandidateEntry, payload: UpstreamPayload<Op>) => string | null;
  readonly onEmpty: (context: DiscoverCandidatesEmptyContext<Op>) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: ProtocolError;
  };
}

export const createDiscoverCandidatesStage = <Op extends UpstreamOperation>(
  options: DiscoverCandidatesOptions<Op>,
) => {
  const { defineStage } = gatewayFactsFor<Op>();
  return defineStage({
    name: options.name ?? 'discover-candidates',
    through: {
      request: {
        needs: {
          requestedModel: required<string>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        provides: {
          candidates: required<readonly CandidateEntry[]>(),
        },
        consumes: [],
      },
      response: {
        needs: {},
        provides: {},
        consumes: [],
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
    async execute(facts, scope) {
      const { apiKey, subject } = scope.services.auth;
      const pinnedUpstreamId = options.upstreamId?.(facts.payload);

      let sawModel = false;
      let snapshots: readonly CandidateEntry[] = [];

      if (pinnedUpstreamId === undefined || apiKey.upstreamIds === null || apiKey.upstreamIds.includes(pinnedUpstreamId)) {
        const resolved = await resolveModelCandidates({
          subject,
          upstreamIds: pinnedUpstreamId === undefined ? apiKey.upstreamIds : [pinnedUpstreamId],
          randomizeUpstreams: apiKey.randomizeUpstreams,
          model: facts.requestedModel,
          kind: options.kind,
          repo: scope.services.repo,
        });
        sawModel = resolved.sawModel;
        snapshots = resolved.candidates.map(({ upstream, model, rules }) => ({
          upstream: toUpstreamSnapshot(upstream),
          model: toUpstreamModelSnapshot(model),
          ...(rules === undefined ? {} : { rules }),
        }));
      }

      const viable: CandidateEntry[] = [];
      const incompatibilities = new Set<string>();
      for (const candidate of snapshots) {
        if (!options.supports(candidate, facts.payload)) continue;
        const message = options.incompatibility?.(candidate, facts.payload);
        if (message != null) {
          incompatibilities.add(message);
          continue;
        }
        viable.push(candidate);
      }

      if (viable.length === 0) {
        return options.onEmpty({
          requestedModel: facts.requestedModel,
          payload: facts.payload,
          exists: sawModel,
          incompatibilities: [...incompatibilities],
        });
      }

      return await scope.next({ ...facts, candidates: viable });
    },
  });
};
