import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  collectOpenAIResponsesCompactionTurn,
  combineUsageEntries,
  runOpenAIResponsesCompactionDecrypt,
  runOpenAIResponsesCompactionShim,
  type CompactionOrchestrationResult,
} from '../../common/lib/compact.ts';
import { openaiResponsesTarget } from '../../openai-responses/lib/request-shaping.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const dispatchOpenAIResponsesCompactStage = chatOperationFacts('openaiResponsesCompact').defineStage({
  name: 'openai-responses-compact:dispatch',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesCompactPayload>(),
    },
  },
  into: {
    native: {
      target: chatOperationFacts('openaiResponsesCompact'),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    generate: {
      target: chatOperationFacts('openaiResponses'),
      request: {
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
          outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        },
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
  execute: async (facts, scope) => {
    const targetApi = openaiResponsesTarget.pick(facts.candidate.model.endpoints);
    const enabledFlags = facts.candidate.model.enabledFlags;
    const shimEnabled = enabledFlags.includes('openai-responses-compact-shim') || targetApi !== 'openaiResponses';
    const decryptEnabled = enabledFlags.includes('openai-responses-compact-decrypt');

    if (!shimEnabled && !decryptEnabled) {
      return await scope.into.native(facts);
    }

    const runGenerateTurn = (payload: CanonicalOpenAIResponsesPayload) =>
      collectOpenAIResponsesCompactionTurn(
        scope.into.generate({
          ...facts,
          payload,
        }),
        scope,
      );

    const finalize = (result: CompactionOrchestrationResult<OpenAIResponsesCompactionResultEx>) => {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => result.usageEntries);
      if (result.kind === 'error') {
        return {
          http: result.http,
          outcome: { kind: 'error' as const, error: result.error },
          ...(result.selectedCandidate !== undefined ? { selectedCandidate: result.selectedCandidate } : {}),
          usage,
        };
      }
      return {
        http: result.http,
        outcome: { kind: 'result' as const, value: result.value },
        ...(result.selectedCandidate !== undefined ? { selectedCandidate: result.selectedCandidate } : {}),
        usage,
      };
    };

    if (shimEnabled) {
      return finalize(await runOpenAIResponsesCompactionShim({
        payload: facts.payload as CanonicalOpenAIResponsesPayload,
        runTurn: runGenerateTurn,
        scope,
      }));
    }

    // Native `/responses/compact` followed by plaintext decryption replay.
    const nativeCall = scope.into.native(facts);
    let nativeAnswer: Awaited<typeof nativeCall>;
    try {
      nativeAnswer = await nativeCall;
    } catch (panic) {
      scope.abort(nativeCall, panic).discard();
      throw panic;
    }

    let nativeResult: OpenAIResponsesCompactionResultEx;
    let nativeHttp: HttpResponseFact | null;
    let nativeSelected: SelectedCandidate | undefined;
    const initialUsageEntries: UsageEntry[] = [];
    try {
      nativeHttp = nativeAnswer.http;
      nativeSelected = nativeAnswer.selectedCandidate;
      if (nativeAnswer.usage !== undefined) {
        initialUsageEntries.push(...(await scope.read(nativeAnswer.usage)));
      }
      if (nativeAnswer.outcome.kind === 'error') {
        return finalize({
          kind: 'error',
          http: nativeHttp,
          selectedCandidate: nativeSelected,
          error: nativeAnswer.outcome.error,
          usageEntries: combineUsageEntries(initialUsageEntries),
        });
      }
      if (nativeAnswer.outcome.kind !== 'result') {
        return finalize({
          kind: 'error',
          http: nativeHttp,
          selectedCandidate: nativeSelected,
          error: {
            source: 'upstream',
            status: 502,
            body: {
              error: {
                type: 'server_error',
                message: 'Native OpenAI Responses compact returned a non-scalar outcome.',
              },
            },
          },
          usageEntries: combineUsageEntries(initialUsageEntries),
        });
      }
      nativeResult = nativeAnswer.outcome.value;
    } finally {
      scope.abort(nativeCall).discard();
    }

    const decrypted = await runOpenAIResponsesCompactionDecrypt({
      model: facts.payload.model,
      nativeResult: {
        ...nativeResult,
        output: nativeResult.output as unknown as readonly OpenAIResponsesOutputItemEx[],
      },
      nativeHttp,
      nativeSelectedCandidate: nativeSelected,
      initialUsageEntries,
      runReplayTurn: runGenerateTurn,
      scope,
    });
    if (decrypted.kind === 'error') {
      return finalize(decrypted);
    }
    return finalize({
      ...decrypted,
      value: decrypted.value as unknown as OpenAIResponsesCompactionResultEx,
    });
  },
});
