import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { ChatTargetApi, SelectedCandidate, UsageEntry } from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  buildCompactionEnvelope,
  CACHE_SHARING_SUMMARIZATION_PROMPT,
  collectOpenAIResponsesEventStream,
  combineUsageEntries,
  compactorSystemMessage,
  containsCompactionTrigger,
  encodeShimCompactionPayload,
  EXACT_REPEAT_PREFIX,
  EXACT_REPEAT_SUFFIX,
  summarizationUserMessage,
  summaryTextFromOutput,
  sumResponseUsage,
} from '../lib/compact-shim.ts';
import { syntheticOpenAIResponsesEventsFromResult } from '../lib/stateful-store.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const compactTriggerStage = chatOperationFacts<'openaiResponses'>().defineStage({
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

    const collectCall = async (
      payload: CanonicalOpenAIResponsesPayload,
    ): Promise<
      | {
        readonly kind: 'collected';
        readonly http: HttpResponseFact | null;
        readonly selectedCandidate: SelectedCandidate | undefined;
        readonly response: OpenAIResponsesResultEx;
        readonly usageEntries: readonly UsageEntry[];
      }
      | {
        readonly kind: 'stream-error';
        readonly http: HttpResponseFact | null;
        readonly selectedCandidate: SelectedCandidate | undefined;
        readonly error: ProtocolStreamError<HttpStreamError>;
        readonly usageEntries: readonly UsageEntry[];
      }
      | {
        readonly kind: 'passthrough-error';
        readonly http: HttpResponseFact | null;
        readonly outcome: UpstreamOutcome<'openaiResponses'>;
        readonly selectedCandidate: SelectedCandidate | undefined;
        readonly usageEntries: readonly UsageEntry[];
      }
    > => {
      const call = scope.next({ ...facts, payload });
      let answer: Awaited<typeof call>;
      try {
        answer = await call;
      } catch (panic) {
        scope.abort(call, panic).discard();
        throw panic;
      }

      try {
        if (answer.outcome.kind === 'error') {
          const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
          return {
            kind: 'passthrough-error',
            http: answer.http,
            outcome: answer.outcome,
            selectedCandidate: answer.selectedCandidate,
            usageEntries,
          };
        }

        if (answer.outcome.kind === 'result') {
          const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
          return {
            kind: 'collected',
            http: answer.http,
            selectedCandidate: answer.selectedCandidate,
            response: answer.outcome.value,
            usageEntries,
          };
        }

        const collected = await collectOpenAIResponsesEventStream(scope.read(answer.outcome.stream));
        const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
        if (!collected.ok) {
          return {
            kind: 'stream-error',
            http: answer.http,
            selectedCandidate: answer.selectedCandidate,
            error: collected.error,
            usageEntries,
          };
        }
        return {
          kind: 'collected',
          http: answer.http,
          selectedCandidate: answer.selectedCandidate,
          response: collected.response,
          usageEntries,
        };
      } finally {
        scope.discard(call);
      }
    };

    const syntheticReturn = (
      http: HttpResponseFact | null,
      selectedCandidate: SelectedCandidate | undefined,
      response: OpenAIResponsesResultEx,
      usageEntries: readonly UsageEntry[],
    ) => {
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
        yield* syntheticOpenAIResponsesEventsFromResult(response);
      });
      const combined = combineUsageEntries(usageEntries);
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
      return {
        http,
        outcome: { kind: 'stream' as const, stream },
        ...(selectedCandidate !== undefined ? { selectedCandidate } : {}),
        usage,
      };
    };

    const streamErrorReturn = (
      http: HttpResponseFact | null,
      selectedCandidate: SelectedCandidate | undefined,
      error: ProtocolStreamError<HttpStreamError>,
      usageEntries: readonly UsageEntry[],
    ) => {
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
        yield { ok: false, error };
      });
      const combined = combineUsageEntries(usageEntries);
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
      return {
        http,
        outcome: { kind: 'stream' as const, stream },
        ...(selectedCandidate !== undefined ? { selectedCandidate } : {}),
        usage,
      };
    };

    const abortedReturn = (
      http: HttpResponseFact | null,
      selectedCandidate: SelectedCandidate | undefined,
      usageEntries: readonly UsageEntry[],
    ) => {
      const combined = combineUsageEntries(usageEntries);
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
      return {
        http,
        outcome: {
          kind: 'error' as const,
          error: {
            source: 'local' as const,
            status: 499,
            body: { error: { type: 'cancelled', message: 'Request aborted.' } },
          },
        },
        ...(selectedCandidate !== undefined ? { selectedCandidate } : {}),
        usage,
      };
    };

    if (shimEnabled) {
      const originalPayload = facts.payload;
      const historyItems = originalPayload.input.filter(item => item.type !== 'compaction_trigger');
      const runGenerate = async (input: CanonicalOpenAIResponsesInputItem[]) => await collectCall({
        ...originalPayload,
        input,
        store: false,
      });

      const first = await runGenerate([
        ...historyItems,
        summarizationUserMessage(CACHE_SHARING_SUMMARIZATION_PROMPT),
      ]);
      if (first.kind === 'passthrough-error') {
        const usage = scope.createDeferred<readonly UsageEntry[]>(async () => first.usageEntries);
        return {
          http: first.http,
          outcome: first.outcome,
          ...(first.selectedCandidate !== undefined ? { selectedCandidate: first.selectedCandidate } : {}),
          usage,
        };
      }
      if (first.kind === 'stream-error') {
        return streamErrorReturn(first.http, first.selectedCandidate, first.error, first.usageEntries);
      }

      const firstText = summaryTextFromOutput(first.response.output);
      if (firstText.trim().length > 0) {
        const synthesized = buildCompactionEnvelope(
          createRandomOpenAIResponsesItemId('compaction'),
          firstText,
          first.response,
        );
        return syntheticReturn(first.http, first.selectedCandidate, synthesized, first.usageEntries);
      }

      if (scope.signal.aborted) {
        return abortedReturn(first.http, first.selectedCandidate, first.usageEntries);
      }

      scope.log.warn('Floway: OpenAI Responses compact shim cache-sharing summarization returned no assistant text; retrying with the legacy system-prompt summarizer');

      const fallback = await runGenerate([
        compactorSystemMessage(),
        ...historyItems,
        summarizationUserMessage('<system-reminder>Produce the handoff summary now per the instructions above.</system-reminder>'),
      ]);
      if (fallback.kind === 'passthrough-error') {
        const combined = combineUsageEntries([...first.usageEntries, ...fallback.usageEntries]);
        const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
        return {
          http: fallback.http,
          outcome: fallback.outcome,
          ...(fallback.selectedCandidate !== undefined ? { selectedCandidate: fallback.selectedCandidate } : {}),
          usage,
        };
      }
      if (fallback.kind === 'stream-error') {
        return streamErrorReturn(
          fallback.http,
          fallback.selectedCandidate,
          fallback.error,
          [...first.usageEntries, ...fallback.usageEntries],
        );
      }

      const fallbackText = summaryTextFromOutput(fallback.response.output);
      if (fallbackText.trim().length === 0) {
        throw new Error('OpenAI Responses compact shim: the summarization turn closed no assistant text to summarize');
      }

      const combinedResponseUsage = sumResponseUsage(first.response.usage, fallback.response.usage);
      const combinedResponse: OpenAIResponsesResultEx = {
        ...fallback.response,
        ...(combinedResponseUsage === undefined ? {} : { usage: combinedResponseUsage }),
      };
      const synthesized = buildCompactionEnvelope(
        createRandomOpenAIResponsesItemId('compaction'),
        fallbackText,
        combinedResponse,
      );
      return syntheticReturn(
        fallback.http,
        fallback.selectedCandidate,
        synthesized,
        [...first.usageEntries, ...fallback.usageEntries],
      );
    }

    // Native compaction followed by plaintext decryption replay.
    const native = await collectCall(facts.payload);
    if (native.kind === 'passthrough-error') {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => native.usageEntries);
      return {
        http: native.http,
        outcome: native.outcome,
        ...(native.selectedCandidate !== undefined ? { selectedCandidate: native.selectedCandidate } : {}),
        usage,
      };
    }
    if (native.kind === 'stream-error') {
      return streamErrorReturn(native.http, native.selectedCandidate, native.error, native.usageEntries);
    }

    let responseUsage = native.response.usage;
    const accumulatedUsage: UsageEntry[] = [...native.usageEntries];
    let sawCompaction = false;
    const output: OpenAIResponsesOutputItemEx[] = [];

    for (const item of native.response.output) {
      if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') {
        output.push(item);
        continue;
      }
      sawCompaction = true;
      if (scope.signal.aborted) {
        return abortedReturn(native.http, native.selectedCandidate, accumulatedUsage);
      }
      const replay = await collectCall({
        model: facts.payload.model,
        input: [
          {
            type: 'message',
            role: 'system',
            content: [{ type: 'input_text', text: EXACT_REPEAT_PREFIX }],
          },
          item,
          {
            type: 'message',
            role: 'system',
            content: [{ type: 'input_text', text: EXACT_REPEAT_SUFFIX }],
          },
        ],
        store: false,
      });
      accumulatedUsage.push(...replay.usageEntries);
      if (replay.kind === 'passthrough-error') {
        const combined = combineUsageEntries(accumulatedUsage);
        const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
        return {
          http: replay.http,
          outcome: replay.outcome,
          ...(replay.selectedCandidate !== undefined ? { selectedCandidate: replay.selectedCandidate } : {}),
          usage,
        };
      }
      if (replay.kind === 'stream-error') {
        return streamErrorReturn(replay.http, replay.selectedCandidate, replay.error, accumulatedUsage);
      }

      const text = summaryTextFromOutput(replay.response.output);
      if (text.length === 0) {
        throw new Error('OpenAI Responses compact decryption: the replay turn closed no assistant text');
      }
      responseUsage = sumResponseUsage(responseUsage, replay.response.usage);
      output.push({
        ...item,
        encrypted_content: encodeShimCompactionPayload(text),
      });
    }

    if (!sawCompaction) {
      throw new Error('OpenAI Responses compact decryption: native compaction returned no compaction output item');
    }

    const decrypted: OpenAIResponsesResultEx = {
      ...native.response,
      output,
      ...(responseUsage === undefined ? {} : { usage: responseUsage }),
    };
    return syntheticReturn(native.http, native.selectedCandidate, decrypted, accumulatedUsage);
  },
});
