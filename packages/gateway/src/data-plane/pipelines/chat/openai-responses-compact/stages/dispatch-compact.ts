import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type ChatTargetApi,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  buildCompactionEnvelope,
  CACHE_SHARING_SUMMARIZATION_PROMPT,
  collectOpenAIResponsesEventStream,
  combineUsageEntries,
  compactorSystemMessage,
  encodeShimCompactionPayload,
  EXACT_REPEAT_PREFIX,
  EXACT_REPEAT_SUFFIX,
  summarizationUserMessage,
  summaryTextFromOutput,
  sumResponseUsage,
} from '../../openai-responses/lib/compact-shim.ts';
import { openaiResponsesTarget } from '../../openai-responses/lib/request-shaping.ts';
import { protocolErrorFromOpenAIResponsesStreamError } from '../../openai-responses/lib/response-resource.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesCompactPayload,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError, UpstreamOutcome } from '@floway-dev/upstream';

export const dispatchOpenAIResponsesCompactStage = chatOperationFacts<'openaiResponsesCompact'>().defineStage({
  name: 'openai-responses-compact:dispatch',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesCompactPayload>(),
    },
  },
  into: {
    native: {
      target: gatewayOperationFacts<'openaiResponsesCompact'>(),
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
      target: chatOperationFacts<'openaiResponses'>(),
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
          targetApi: optional<ChatTargetApi>(),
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

    const collectGenerateTurn = async (
      payload: CanonicalOpenAIResponsesPayload,
    ): Promise<
      | {
        readonly kind: 'ok';
        readonly http: HttpResponseFact | null;
        readonly selectedCandidate: SelectedCandidate | undefined;
        readonly response: OpenAIResponsesResultEx;
        readonly usageEntries: readonly UsageEntry[];
      }
      | {
        readonly kind: 'error';
        readonly http: HttpResponseFact | null;
        readonly selectedCandidate: SelectedCandidate | undefined;
        readonly error: ProtocolError;
        readonly usageEntries: readonly UsageEntry[];
      }
    > => {
      const call = scope.into.generate({
        ...facts,
        payload,
        targetApi,
      });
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
            kind: 'error',
            http: answer.http,
            selectedCandidate: answer.selectedCandidate,
            error: answer.outcome.error,
            usageEntries,
          };
        }

        if (answer.outcome.kind === 'result') {
          const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
          return {
            kind: 'ok',
            http: answer.http,
            selectedCandidate: answer.selectedCandidate,
            response: answer.outcome.value,
            usageEntries,
          };
        }

        const collected = await collectOpenAIResponsesEventStream(scope.read(answer.outcome.stream));
        const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
        if (!collected.ok) {
          if (scope.signal.aborted) {
            return {
              kind: 'error',
              http: answer.http,
              selectedCandidate: answer.selectedCandidate,
              error: {
                source: 'local',
                status: 499,
                body: { error: { type: 'cancelled', message: 'Request aborted.' } },
              },
              usageEntries,
            };
          }
          return {
            kind: 'error',
            http: answer.http,
            selectedCandidate: answer.selectedCandidate,
            error: protocolErrorFromOpenAIResponsesStreamError(collected.error),
            usageEntries,
          };
        }

        return {
          kind: 'ok',
          http: answer.http,
          selectedCandidate: answer.selectedCandidate,
          response: collected.response,
          usageEntries,
        };
      } finally {
        scope.discard(call);
      }
    };

    const returnCompact = (
      http: HttpResponseFact | null,
      selectedCandidate: SelectedCandidate | undefined,
      value: OpenAIResponsesCompactionResultEx,
      usageEntries: readonly UsageEntry[],
    ) => {
      const combined = combineUsageEntries(usageEntries);
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
      return {
        http,
        outcome: { kind: 'result' as const, value },
        ...(selectedCandidate !== undefined ? { selectedCandidate } : {}),
        usage,
      };
    };

    const returnError = (
      http: HttpResponseFact | null,
      selectedCandidate: SelectedCandidate | undefined,
      error: ProtocolError,
      usageEntries: readonly UsageEntry[],
    ) => {
      const combined = combineUsageEntries(usageEntries);
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => combined);
      return {
        http,
        outcome: { kind: 'error' as const, error },
        ...(selectedCandidate !== undefined ? { selectedCandidate } : {}),
        usage,
      };
    };

    const abortedError: ProtocolError = {
      source: 'local',
      status: 499,
      body: { error: { type: 'cancelled', message: 'Request aborted.' } },
    };

    if (shimEnabled) {
      const basePayload = facts.payload as CanonicalOpenAIResponsesPayload;
      const historyItems = basePayload.input.filter(item => item.type !== 'compaction_trigger');
      const runGenerate = async (input: CanonicalOpenAIResponsesInputItem[]) =>
        await collectGenerateTurn({
          ...basePayload,
          input,
          store: false,
        });

      const first = await runGenerate([
        ...historyItems,
        summarizationUserMessage(CACHE_SHARING_SUMMARIZATION_PROMPT),
      ]);
      if (first.kind === 'error') {
        return returnError(first.http, first.selectedCandidate, first.error, first.usageEntries);
      }

      const firstText = summaryTextFromOutput(first.response.output);
      if (firstText.trim().length > 0) {
        const synthesized = buildCompactionEnvelope(
          createRandomOpenAIResponsesItemId('compaction'),
          firstText,
          first.response,
        );
        return returnCompact(first.http, first.selectedCandidate, synthesized, first.usageEntries);
      }

      if (scope.signal.aborted) {
        return returnError(first.http, first.selectedCandidate, abortedError, first.usageEntries);
      }

      scope.log.warn('Floway: OpenAI Responses compact shim cache-sharing summarization returned no assistant text; retrying with the legacy system-prompt summarizer');

      const fallback = await runGenerate([
        compactorSystemMessage(),
        ...historyItems,
        summarizationUserMessage('<system-reminder>Produce the handoff summary now per the instructions above.</system-reminder>'),
      ]);
      if (fallback.kind === 'error') {
        return returnError(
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
      return returnCompact(
        fallback.http,
        fallback.selectedCandidate,
        synthesized,
        [...first.usageEntries, ...fallback.usageEntries],
      );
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
    const accumulatedUsage: UsageEntry[] = [];
    try {
      nativeHttp = nativeAnswer.http;
      nativeSelected = nativeAnswer.selectedCandidate;
      if (nativeAnswer.usage !== undefined) {
        accumulatedUsage.push(...(await scope.read(nativeAnswer.usage)));
      }
      if (nativeAnswer.outcome.kind === 'error') {
        return returnError(nativeHttp, nativeSelected, nativeAnswer.outcome.error, accumulatedUsage);
      }
      if (nativeAnswer.outcome.kind !== 'result') {
        throw new Error('Native OpenAI Responses compact returned a non-scalar outcome');
      }
      nativeResult = nativeAnswer.outcome.value;
    } finally {
      scope.discard(nativeCall);
    }

    let responseUsage = nativeResult.usage;
    let sawCompaction = false;
    const output: OpenAIResponsesOutputItemEx[] = [];

    for (const item of nativeResult.output) {
      if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') {
        output.push(item as OpenAIResponsesOutputItemEx);
        continue;
      }
      sawCompaction = true;
      if (scope.signal.aborted) {
        return returnError(nativeHttp, nativeSelected, abortedError, accumulatedUsage);
      }
      const replay = await collectGenerateTurn({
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
      if (replay.kind === 'error') {
        return returnError(replay.http, replay.selectedCandidate, replay.error, accumulatedUsage);
      }
      const text = summaryTextFromOutput(replay.response.output);
      if (text.length === 0) {
        throw new Error('OpenAI Responses compact decryption: the replay turn closed no assistant text');
      }
      responseUsage = sumResponseUsage(responseUsage, replay.response.usage);
      output.push({
        ...item,
        encrypted_content: encodeShimCompactionPayload(text),
      } as OpenAIResponsesOutputItemEx);
    }

    if (!sawCompaction) {
      throw new Error('OpenAI Responses compact decryption: native compaction returned no compaction output item');
    }

    const decrypted: OpenAIResponsesCompactionResultEx = {
      ...nativeResult,
      output,
      ...(responseUsage === undefined ? {} : { usage: responseUsage }),
    };
    return returnCompact(nativeHttp, nativeSelected, decrypted, accumulatedUsage);
  },
});
