import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { ChatTargetApi, SelectedCandidate, UsageEntry } from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  collectOpenAIResponsesCompactionTurn,
  combineUsageEntries,
  containsCompactionTrigger,
  runOpenAIResponsesCompactionDecrypt,
  runOpenAIResponsesCompactionShim,
  type CompactionOrchestrationResult,
} from '../../common/lib/compact.ts';
import { syntheticOpenAIResponsesEventsFromResult } from '../lib/stateful-store.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const compactTriggerStage = chatOperationFacts('openaiResponses').defineStage({
  name: 'openai-responses:compact-trigger',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        targetApi: required<ChatTargetApi>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
  execute: async (facts, scope) => {
    if (!containsCompactionTrigger(facts.payload.input)) {
      return await scope.next(facts);
    }

    const enabledFlags = facts.candidate.model.enabledFlags;
    const shimEnabled = enabledFlags.includes('openai-responses-compact-shim') || facts.targetApi !== 'openaiResponses';
    const decryptEnabled = enabledFlags.includes('openai-responses-compact-decrypt');

    if (!shimEnabled && !decryptEnabled) {
      return await scope.next(facts);
    }

    const runTurn = (payload: CanonicalOpenAIResponsesPayload) =>
      collectOpenAIResponsesCompactionTurn(scope.next({ ...facts, payload }), scope);

    const finalize = (result: CompactionOrchestrationResult<OpenAIResponsesResultEx>) => {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => result.usageEntries);
      if (result.kind === 'error') {
        return {
          http: result.http,
          outcome: { kind: 'error' as const, error: result.error },
          ...(result.selectedCandidate !== undefined ? { selectedCandidate: result.selectedCandidate } : {}),
          usage,
        };
      }
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
        yield* syntheticOpenAIResponsesEventsFromResult(result.value);
      });
      return {
        http: result.http,
        outcome: { kind: 'stream' as const, stream },
        ...(result.selectedCandidate !== undefined ? { selectedCandidate: result.selectedCandidate } : {}),
        usage,
      };
    };

    if (shimEnabled) {
      return finalize(await runOpenAIResponsesCompactionShim({
        payload: facts.payload,
        runTurn,
        scope,
      }));
    }

    const native = await runTurn(facts.payload);
    if (native.kind === 'error') {
      return finalize({
        kind: 'error',
        http: native.http,
        selectedCandidate: native.selectedCandidate,
        error: native.error,
        usageEntries: combineUsageEntries(native.usageEntries),
      });
    }

    return finalize(await runOpenAIResponsesCompactionDecrypt({
      model: facts.payload.model,
      nativeResult: native.response,
      nativeHttp: native.http,
      nativeSelectedCandidate: native.selectedCandidate,
      initialUsageEntries: native.usageEntries,
      runReplayTurn: runTurn,
      scope,
    }));
  },
});
