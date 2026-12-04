import {
  selectAffinityCandidates,
  type AffinityRequestAnalysis,
} from './affinity.ts';
import type { ChatTargetApi } from './target-picker.ts';
import {
  defineGatewayOpFacts,
  type AttemptTarget,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
} from '../../common/facts.ts';
import { required, type HostScope, type Stage, type WorkerScope } from '@floway-dev/pipeline';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import type { ProtocolError, UpstreamOp, UpstreamOutcome, UpstreamRequestPayload } from '@floway-dev/upstream';

export type AffinityResolveScope = Pick<HostScope, 'signal'> & WorkerScope<GatewayServices>;

export interface ResolveAffinityStageOptions<Op extends UpstreamOp, THint = unknown> {
  readonly name?: string;
  readonly usesAffinityHint?: boolean;
  readonly analyze: (
    payload: UpstreamRequestPayload<Op>,
    scope: AffinityResolveScope,
    hint: THint,
  ) => Promise<AffinityRequestAnalysis<UpstreamRequestPayload<Op>>> | AffinityRequestAnalysis<UpstreamRequestPayload<Op>>;
  readonly pickTargetApi?: (endpoints: ModelEndpoints) => ChatTargetApi;
  readonly routingUnavailableError: (message: string) => ProtocolError;
}

// Resolves client-carried affinity once per request and projects each viable
// candidate into an immutable AttemptTarget so failover never re-runs HMAC/AEAD
// verification or AST walks per attempt.
export const createResolveAffinityStage = <Op extends UpstreamOp, THint = unknown>(
  options: ResolveAffinityStageOptions<Op, THint>,
): Stage<GatewayOpRequestFacts<Op>, GatewayOpResponseFacts<Op>, GatewayServices, 'through'> => {
  const space = defineGatewayOpFacts<Op>();
  const stageName = options.name ?? 'gateway:resolve-affinity';

  const buildAttemptTargets = async (
    facts: {
      readonly candidates: GatewayOpRequestFacts<Op>['candidates'];
      readonly payload: UpstreamRequestPayload<Op>;
      readonly affinityHint?: unknown;
    },
    scope: AffinityResolveScope,
  ): Promise<
    | { readonly ok: true; readonly attemptTargets: readonly AttemptTarget<UpstreamRequestPayload<Op>>[] }
    | { readonly ok: false; readonly error: ProtocolError }
  > => {
    const analysis = await options.analyze(facts.payload, scope, facts.affinityHint as THint);
    const selection = selectAffinityCandidates(facts.candidates, analysis);
    if ('kind' in selection) {
      return { ok: false, error: options.routingUnavailableError(selection.message) };
    }
    const attemptTargets: AttemptTarget<UpstreamRequestPayload<Op>>[] = selection.entries.map(entry => ({
      candidate: entry.candidate,
      payload: selection.payloadFor(entry.candidate),
      ...(options.pickTargetApi !== undefined
        ? { targetApi: options.pickTargetApi(entry.candidate.model.endpoints) }
        : {}),
      ...(entry.candidate.rules !== undefined ? { aliasRules: entry.candidate.rules } : {}),
      affinityMatched: entry.preferred && !entry.degrades,
      degrades: entry.degrades,
    }));
    return { ok: true, attemptTargets };
  };

  if (options.usesAffinityHint === true) {
    return space.defineStage({
      name: stageName,
      through: {
        request: {
          needs: {
            candidates: required,
            payload: required,
            affinityHint: required,
          },
          provides: {
            attemptTargets: required,
          },
          consumes: ['candidates', 'affinityHint'],
        },
      },
      return: {
        http: required,
        outcome: required,
      },
      execute: async (facts, scope) => {
        const resolved = await buildAttemptTargets(facts, scope);
        if (!resolved.ok) {
          scope.services.dump?.error('gateway');
          return {
            http: null,
            outcome: { kind: 'error', error: resolved.error } as UpstreamOutcome<Op>,
          };
        }
        const { candidates: _candidates, affinityHint: _hint, ...rest } = facts;
        return await scope.next({
          ...rest,
          attemptTargets: resolved.attemptTargets,
        });
      },
    });
  }

  return space.defineStage({
    name: stageName,
    through: {
      request: {
        needs: {
          candidates: required,
          payload: required,
        },
        provides: {
          attemptTargets: required,
        },
        consumes: ['candidates'],
      },
    },
    return: {
      http: required,
      outcome: required,
    },
    execute: async (facts, scope) => {
      const resolved = await buildAttemptTargets(facts, scope);
      if (!resolved.ok) {
        scope.services.dump?.error('gateway');
        return {
          http: null,
          outcome: { kind: 'error', error: resolved.error } as UpstreamOutcome<Op>,
        };
      }
      const { candidates: _candidates, ...rest } = facts;
      return await scope.next({
        ...rest,
        attemptTargets: resolved.attemptTargets,
      });
    },
  });
};
