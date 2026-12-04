import {
  analyzeOpenAIResponsesAffinity,
  openaiResponsesCompactAffinityEgressStage,
} from './affinity-egress.ts';
import {
  openaiResponsesBodySpace,
  openaiResponsesCompactSpace,
  openaiResponsesInputProtocolError,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
  wrapNonJsonOpenAIResponsesError,
} from './facts.ts';
import {
  buildCompactionEnvelope,
  CACHE_SHARING_SUMMARIZATION_PROMPT,
  collectSummaryTurnFromStream,
  compactShimFallbackWarning,
  completeOpenAIResponsesCompaction,
  containsCompactionTrigger,
  encodeShimCompactionPayload,
  EXACT_REPEAT_PREFIX,
  EXACT_REPEAT_SUFFIX,
  expandShimCompactionItems,
  SUMMARIZATION_PROMPT,
  summarizationUserMessage,
} from './lib/compact.ts';
import {
  lowerAgentMessageContent,
  lowerStandaloneToolOutputContent,
  normalizeAssistantInputText,
} from './lib/items.ts';
import {
  billableUsageFromOpenAIResponsesResult,
  rewriteOpenAIResponsesCompactionUsage,
  sumOpenAIResponsesUsage,
} from './lib/usage.ts';
import { parseOpenAIResponsesJsonBody } from './parse-http.ts';
import {
  applyDisableReasoningOnForcedToolChoice,
  applyNormalizeEmptyToolsToolChoice,
  applyNullUnresolvedFunctionCallNamespace,
  applyOpenAIResponsesRoleCompatibility,
  applyStripPromptCacheKey,
  applyVendorDeepSeekNormalize,
  applyVendorQwenNormalize,
} from './shape.ts';
import {
  restoreCollaborationCompactionOutput,
  rewriteCollaborationShimPayload,
} from './stages/collaboration-shim.ts';
import { prepareHostedToolsRequest } from './stages/hosted-tools/index.ts';
import { openaiResponsesCompactSessionStage } from './stages/session.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  createComputeUsageStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/compute-usage.ts';
import { buildUpstreamTargetsForOp, createDispatchUpstreamStage } from '../../common/dispatch-upstream.ts';
import { filterResponseHeaders, renderUpstreamErrorResponse } from '../../common/errors.ts';
import { defineGatewayOpFacts, type GatewayServices } from '../../common/facts.ts';
import { createFailoverStage } from '../../common/failover.ts';
import { HTTP_PIPELINE_ENTRY, HTTP_PIPELINE_EXIT } from '../../common/http-encode.ts';
import type { HttpPipelineEntryInput, HttpPipelineEntryOutput } from '../../common/http-host.ts';
import { createMeasurePerformanceStage } from '../../common/measure-performance.ts';
import { recordUsageStage } from '../../common/record-usage.ts';
import { createResolveCandidatesStage } from '../../common/resolve-candidates.ts';
import { applyRulesToOpenAIResponses } from '../common/alias-rules.ts';
import type { ChatBodyPipeline } from '../common/facts.ts';
import { createResolveAffinityStage } from '../common/resolve-affinity.ts';
import {
  asEntry,
  ok,
  required,
  setHeader,
  type Entry,
  type HostScope,
  type ManagedStream,
  type ProducerScope,
  type Result,
} from '@floway-dev/pipeline';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesCompactPayload,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  encodeJsonBody,
  hasFlag,
  type HttpResponseFact,
  type ProtocolError,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const syntheticStreamFromResult = (
  scope: ProducerScope<GatewayServices>,
  result: OpenAIResponsesResultEx,
  terminal?: 'response.completed',
): ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError> =>
  scope.createStream(() =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
      for (const frame of openaiResponsesResultToEvents(result, {
        genericOutputItems: true,
        ...(terminal !== undefined ? { terminal } : {}),
      })) {
        yield ok(frame.event);
      }
    })());

type GenerateCallOutcome = {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
};

// Runs a generate-mode compaction simulation (cache-sharing prefix first,
// falling back once to the legacy system-prompt summarizer when textless).
// Explicitly discards every child call so the caller owns zero lingering calls.
const runSimulatedCompaction = async (args: {
  readonly originalPayload: CanonicalOpenAIResponsesPayload;
  readonly scope: Pick<HostScope, 'read' | 'discard' | 'abort'>;
  readonly runGenerate: (payload: CanonicalOpenAIResponsesPayload) => Promise<GenerateCallOutcome>;
}): Promise<
  | { readonly kind: 'ok'; readonly http: HttpResponseFact | null; readonly result: OpenAIResponsesResultEx }
  | { readonly kind: 'error'; readonly http: HttpResponseFact | null; readonly error: ProtocolError }
> => {
  const { originalPayload, scope, runGenerate } = args;
  const historyItems = originalPayload.input.filter(item => item.type !== 'compaction_trigger');

  const callGenerate = async (
    input: CanonicalOpenAIResponsesInputItem[],
  ): Promise<
    | { readonly kind: 'turn'; readonly http: HttpResponseFact | null; readonly response: OpenAIResponsesResultEx; readonly text: string }
    | { readonly kind: 'error'; readonly http: HttpResponseFact | null; readonly error: ProtocolError }
  > => {
    const call = runGenerate({ ...originalPayload, input, store: false });
    let settled = false;
    try {
      const answer = await call;
      settled = true;
      if (answer.outcome.kind === 'error') {
        return { kind: 'error', http: answer.http, error: answer.outcome.error };
      }
      if (answer.outcome.kind === 'result') {
        return {
          kind: 'turn',
          http: answer.http,
          response: answer.outcome.value,
          text: answer.outcome.value.output
            .flatMap(item => (item.type === 'message' ? item.content : []))
            .flatMap(block => (block.type === 'output_text' ? [block.text] : []))
            .join(''),
        };
      }
      const turn = await collectSummaryTurnFromStream(scope, answer.outcome.stream);
      return { kind: 'turn', http: answer.http, response: turn.response, text: turn.text };
    } finally {
      if (settled) scope.discard(call);
      else scope.abort(call).discard();
    }
  };

  const turn1 = await callGenerate([
    ...historyItems,
    summarizationUserMessage(CACHE_SHARING_SUMMARIZATION_PROMPT),
  ]);
  if (turn1.kind === 'error') return turn1;
  if (turn1.text.trim().length > 0) {
    return {
      kind: 'ok',
      http: turn1.http,
      result: buildCompactionEnvelope(
        createRandomOpenAIResponsesItemId('compaction'),
        turn1.text,
        turn1.response,
      ),
    };
  }

  compactShimFallbackWarning();

  const compactorSystemMessage: CanonicalOpenAIResponsesInputItem = {
    type: 'message',
    role: 'system',
    content: [{ type: 'input_text', text: SUMMARIZATION_PROMPT }],
  };
  const turn2 = await callGenerate([
    compactorSystemMessage,
    ...historyItems,
    summarizationUserMessage('<system-reminder>Produce the handoff summary now per the instructions above.</system-reminder>'),
  ]);
  if (turn2.kind === 'error') return turn2;
  if (turn2.text.trim().length === 0) {
    throw new Error('OpenAI Responses compact shim: the summarization turn closed no assistant text to summarize');
  }

  const combinedUsage = sumOpenAIResponsesUsage(turn1.response.usage, turn2.response.usage);
  const combinedResponse: OpenAIResponsesResultEx = {
    ...turn2.response,
    ...(combinedUsage === undefined ? {} : { usage: combinedUsage }),
  };
  return {
    kind: 'ok',
    http: turn2.http,
    result: buildCompactionEnvelope(
      createRandomOpenAIResponsesItemId('compaction'),
      turn2.text,
      combinedResponse,
    ),
  };
};

// Replays every opaque compaction item from a native compaction response through
// the same model to recover plaintext and re-pack it into our portable base64url
// container. Discards every replay child call cleanly before returning.
const runDecryptCompactionOutput = async <
  TResult extends { readonly output: readonly OpenAIResponsesOutputItemEx[]; readonly usage?: OpenAIResponsesResultEx['usage'] },
>(args: {
  readonly originalModel: string;
  readonly nativeResult: TResult;
  readonly scope: Pick<HostScope, 'read' | 'discard' | 'abort'>;
  readonly runReplay: (payload: CanonicalOpenAIResponsesPayload) => Promise<GenerateCallOutcome>;
}): Promise<
  | { readonly kind: 'ok'; readonly result: TResult }
  | { readonly kind: 'error'; readonly http: HttpResponseFact | null; readonly error: ProtocolError }
> => {
  const { originalModel, nativeResult, scope, runReplay } = args;
  let usage = nativeResult.usage;
  let sawCompaction = false;
  const output: OpenAIResponsesOutputItemEx[] = [];

  for (const item of nativeResult.output) {
    if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') {
      output.push(item);
      continue;
    }
    sawCompaction = true;
    const replayPayload: CanonicalOpenAIResponsesPayload = {
      model: originalModel,
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: EXACT_REPEAT_PREFIX }] },
        item,
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: EXACT_REPEAT_SUFFIX }] },
      ],
      store: false,
    };
    const call = runReplay(replayPayload);
    let settled = false;
    let replayResponse: OpenAIResponsesResultEx;
    let text: string;
    try {
      const answer = await call;
      settled = true;
      if (answer.outcome.kind === 'error') {
        return { kind: 'error', http: answer.http, error: answer.outcome.error };
      }
      if (answer.outcome.kind !== 'stream') {
        throw new Error('OpenAI Responses compact decryption expected a stream outcome from replay turn');
      }
      ({ response: replayResponse, text } = await collectSummaryTurnFromStream(scope, answer.outcome.stream));
    } finally {
      if (settled) scope.discard(call);
      else scope.abort(call).discard();
    }

    if (text.length === 0) {
      throw new Error('OpenAI Responses compact decryption: the replay turn closed no assistant text');
    }
    usage = sumOpenAIResponsesUsage(usage, replayResponse.usage);
    output.push({
      ...item,
      encrypted_content: encodeShimCompactionPayload(text),
    });
  }

  if (!sawCompaction) {
    throw new Error('OpenAI Responses compact decryption: native compaction returned no compaction output item');
  }

  return {
    kind: 'ok',
    result: {
      ...nativeResult,
      output,
      ...(usage === undefined ? {} : { usage }),
    },
  };
};

// Mounted inside `openaiResponsesBody`: unconditionally expands portable
// gateway-owned compaction containers, and handles `compaction_trigger`
// RemoteCompactionV2 turns when the compact shim or compact-decrypt is active.
export const compactTriggerShimStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:compact-shim',
  through: {
    request: {
      needs: {
        model: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const expanded = expandShimCompactionItems(facts.payload);
    const expandedFacts = expanded === facts.payload ? facts : { ...facts, payload: expanded };

    if (!containsCompactionTrigger(expanded.input)) {
      return await scope.next(expandedFacts);
    }

    const targetApi = openaiResponsesTarget.pick(facts.model.endpoints);
    const flagOn = hasFlag(facts.model, 'openai-responses-compact-shim');
    const decryptFlagOn = hasFlag(facts.model, 'openai-responses-compact-decrypt');
    const structurallyRequired = targetApi !== 'openaiResponses';

    if (flagOn || structurallyRequired) {
      const simulated = await runSimulatedCompaction({
        originalPayload: expanded,
        scope,
        runGenerate: payload => scope.next({ ...expandedFacts, payload }),
      });
      if (simulated.kind === 'error') {
        return {
          http: simulated.http,
          outcome: { kind: 'error', error: simulated.error },
        };
      }
      return {
        http: simulated.http,
        outcome: { kind: 'stream', stream: syntheticStreamFromResult(scope, simulated.result) },
      };
    }

    if (!decryptFlagOn) {
      return await scope.next(expandedFacts);
    }

    const nativeCall = scope.next(expandedFacts);
    let nativeSettled = false;
    let nativeHttp: HttpResponseFact | null;
    let nativeResponse: OpenAIResponsesResultEx;
    try {
      const nativeAnswer = await nativeCall;
      nativeSettled = true;
      if (nativeAnswer.outcome.kind === 'error') {
        return { http: nativeAnswer.http, outcome: nativeAnswer.outcome };
      }
      if (nativeAnswer.outcome.kind !== 'stream') {
        throw new Error('OpenAI Responses compact decryption expected a stream outcome from native trigger turn');
      }
      nativeHttp = nativeAnswer.http;
      nativeResponse = await collectSummaryTurnFromStream(scope, nativeAnswer.outcome.stream).then(t => t.response);
    } finally {
      if (nativeSettled) scope.discard(nativeCall);
      else scope.abort(nativeCall).discard();
    }

    const decrypted = await runDecryptCompactionOutput({
      originalModel: expanded.model,
      nativeResult: nativeResponse,
      scope,
      runReplay: payload => scope.next({ ...expandedFacts, payload }),
    });
    if (decrypted.kind === 'error') {
      return { http: decrypted.http, outcome: { kind: 'error', error: decrypted.error } };
    }
    return {
      http: nativeHttp,
      outcome: { kind: 'stream', stream: syntheticStreamFromResult(scope, decrypted.result) },
    };
  },
});

// --- `/v1/responses/compact` HTTP pipeline ---

const parseCompactHttpStage = openaiResponsesCompactSpace.defineStage({
  name: 'openai-responses:compact:parse-http',
  through: {
    request: {
      needs: {
        'http.url': required,
        'http.method': required,
        'http.body': required,
      },
      consumes: ['http.url', 'http.method', 'http.body'],
      provides: {
        modelId: required,
        payload: required,
        delivery: required,
      },
    },
  },
  return: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      ...rest
    } = facts;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': parsed.error.status ?? 400,
        'http.headers': parsed.error.headers ?? [['content-type', 'application/json']],
        'http.body': parsed.error.body,
      };
    }

    scope.services.dump?.requestedModel(parsed.payload.model);
    scope.services.dump?.setWantsStream(false);

    return await scope.next({
      ...rest,
      modelId: parsed.payload.model,
      payload: parsed.payload as CanonicalOpenAIResponsesCompactPayload,
      delivery: {
        createdAt: Math.floor(scope.services.startedAt / 1000),
      },
    });
  },
});

const encodeCompactHttpStage = openaiResponsesCompactSpace.defineStage({
  name: 'openai-responses:compact:encode-http',
  through: {
    request: {
      needs: {
        delivery: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      consumes: ['http', 'outcome'],
      provides: {
        'http.status': required,
        'http.headers': required,
        'http.body': required,
      },
    },
  },
  execute: async (facts, scope) => {
    const { delivery } = facts;
    const answer = await scope.next(facts);
    const { http, outcome, ...rest } = answer;

    if (outcome.kind === 'error') {
      const rendered = renderUpstreamErrorResponse(outcome.error, {
        http,
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      });
      return {
        ...rest,
        'http.status': rendered.status,
        'http.headers': rendered.headers,
        'http.body': rendered.body,
      };
    }

    const rawStatus = (outcome.value as { status?: unknown }).status;
    if (rawStatus === 'failed') {
      scope.services.dump?.failed('compact envelope status=failed');
    }

    const completed = completeOpenAIResponsesCompaction(outcome.value, delivery.createdAt);
    const headers = setHeader(
      filterResponseHeaders(http?.headers ?? [], { stripContentType: true }),
      'content-type',
      'application/json',
    );
    return {
      ...rest,
      'http.status': http?.status ?? 200,
      'http.headers': headers,
      'http.body': encodeJsonBody(completed),
    };
  },
});

const compactNativeSpace = defineGatewayOpFacts<'openaiResponsesCompact'>();

const normalizeCompactUsageStage = compactNativeSpace.defineStage({
  name: 'openai-responses:compact:normalize-usage',
  through: {
    request: {
      needs: {
        candidate: required,
      },
    },
    response: {
      needs: {
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'result') return answer;

    const declaredExclusive = hasFlag(facts.candidate.model, 'usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;
    const normalized = rewriteOpenAIResponsesCompactionUsage(
      answer.outcome.value,
      declaredExclusive,
      identity,
    );
    if (normalized === answer.outcome.value) return answer;
    return {
      ...answer,
      outcome: { kind: 'result', value: normalized },
    };
  },
});

const shapeCompactNativeRequestStage = compactNativeSpace.defineStage({
  name: 'openai-responses:compact:shape-native-request',
  through: {
    request: {
      needs: {
        candidate: required,
        model: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
  },
  execute: async (facts, scope) => {
    let payload: CanonicalOpenAIResponsesCompactPayload = {
      ...facts.payload,
      model: facts.model.id,
      input: normalizeAssistantInputText(facts.payload.input),
    };
    if (facts.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIResponses(
        payload as unknown as CanonicalOpenAIResponsesPayload,
        facts.candidate.rules,
      ) as unknown as CanonicalOpenAIResponsesCompactPayload;
    }
    payload = applyNullUnresolvedFunctionCallNamespace(payload, facts.model.enabledFlags);
    payload = applyOpenAIResponsesRoleCompatibility(payload, facts.model.enabledFlags);
    payload = applyVendorDeepSeekNormalize(payload, facts.model.enabledFlags);
    payload = applyVendorQwenNormalize(payload, facts.model.enabledFlags);
    // Strip gateway-only `store` and `stream` before native compact dispatch.
    const { store: _store, ...withoutStore } = payload as CanonicalOpenAIResponsesCompactPayload & { stream?: unknown };
    const { stream: _stream, ...cleanPayload } = withoutStore;
    return await scope.next({
      ...facts,
      payload: cleanPayload,
    });
  },
});

const createCompactNativeEgress = (plugins: readonly UpstreamPlugin[]) =>
  compactNativeSpace.compose({
    entry: {
      'http.headers': required,
      candidate: required,
      upstream: required,
      model: required,
      payload: required,
    },
    exit: {
      http: required,
      outcome: required,
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiResponsesCompact'>({
        name: 'openai-responses:compact:measure-performance',
        operation: 'chat',
      }),
      createComputeUsageStage<'openaiResponsesCompact'>({
        name: 'openai-responses:compact:compute-usage',
        extractFromResult: (result, ctx) => {
          const billable = billableUsageFromOpenAIResponsesResult(result as OpenAIResponsesResultEx);
          if (billable === null) return [requestOnlyUsageEntry(ctx.identity)];
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(billable))];
        },
      }),
      normalizeCompactUsageStage,
      shapeCompactNativeRequestStage,
    ],
    ending: createDispatchUpstreamStage('openaiResponsesCompact', {
      name: 'openai-responses:compact:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'openaiResponsesCompact'),
  });

const lowerCompactInputShims = (
  payload: CanonicalOpenAIResponsesPayload,
  model: { readonly enabledFlags: readonly Parameters<typeof hasFlag>[1][]; readonly endpoints: Parameters<typeof openaiResponsesTarget.pick>[0] },
): { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload } | { readonly ok: false; readonly error: ProtocolError } => {
  const targetApi = openaiResponsesTarget.pick(model.endpoints);
  let input = normalizeAssistantInputText(payload.input);

  if (
    (targetApi !== 'openaiResponses' || hasFlag(model, 'openai-responses-agent-message-shim'))
    && input.some(item => item.type === 'agent_message')
  ) {
    const lowered: CanonicalOpenAIResponsesInputItem[] = [];
    for (const item of input) {
      if (item.type !== 'agent_message') {
        lowered.push(item);
        continue;
      }
      const result = lowerAgentMessageContent(item);
      if (!result.ok) {
        return { ok: false, error: openaiResponsesInputProtocolError({ message: result.message, param: result.param }) };
      }
      lowered.push({ type: 'message', role: 'user', content: result.content });
    }
    input = lowered;
  }

  if (
    (targetApi !== 'openaiResponses' || hasFlag(model, 'openai-responses-standalone-tool-output-shim'))
    && input.some(item => item.type === 'function_call_output' && item.call_id == null)
  ) {
    const lowered: CanonicalOpenAIResponsesInputItem[] = [];
    for (const [index, item] of input.entries()) {
      if (item.type !== 'function_call_output' || item.call_id != null) {
        lowered.push(item);
        continue;
      }
      const result = lowerStandaloneToolOutputContent(item, index);
      if (!result.ok) {
        return { ok: false, error: openaiResponsesInputProtocolError({ message: result.message, param: result.param }) };
      }
      lowered.push({ type: 'message', role: 'user', content: result.content });
    }
    input = lowered;
  }

  const expanded = expandShimCompactionItems({ ...payload, input });
  return { ok: true, payload: expanded };
};

const compactDispatchStage = openaiResponsesCompactSpace.defineStage({
  name: 'openai-responses:compact:dispatch',
  request: {
    needs: {
      'http.headers': required,
      candidate: required,
      upstream: required,
      model: required,
      payload: required,
      delivery: required,
      modelId: required,
      attemptTarget: required,
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  into: {
    native: {
      target: compactNativeSpace,
      request: {
        consumes: ['delivery', 'modelId', 'attemptTarget'],
        provides: { payload: required },
      },
      response: {
        needs: { http: required, outcome: required },
        provides: { outcome: required },
      },
    },
    generate: {
      target: openaiResponsesBodySpace,
      request: {
        consumes: ['delivery', 'modelId', 'attemptTarget'],
        provides: { payload: required },
      },
      response: {
        needs: { http: required, outcome: required },
        provides: { outcome: required },
      },
    },
  },
  execute: async (facts, scope) => {
    const {
      delivery: _delivery,
      modelId: _modelId,
      attemptTarget: _attemptTarget,
      ...bodyBase
    } = facts;

    const prepared = lowerCompactInputShims(
      facts.payload as unknown as CanonicalOpenAIResponsesPayload,
      facts.model,
    );
    if (!prepared.ok) {
      return { http: null, outcome: { kind: 'error', error: prepared.error } };
    }

    const normalizedPayload: CanonicalOpenAIResponsesPayload = {
      ...prepared.payload,
      model: facts.model.id,
    };
    const targetApi = openaiResponsesTarget.pick(facts.model.endpoints);
    const flagOn = hasFlag(facts.model, 'openai-responses-compact-shim');
    const decryptFlagOn = hasFlag(facts.model, 'openai-responses-compact-decrypt');
    const structurallyRequired = targetApi !== 'openaiResponses';

    if (flagOn || structurallyRequired) {
      const simulated = await runSimulatedCompaction({
        originalPayload: normalizedPayload,
        scope,
        runGenerate: payload => scope.into.generate({ ...bodyBase, payload }),
      });
      if (simulated.kind === 'error') {
        return { http: simulated.http, outcome: { kind: 'error', error: simulated.error } };
      }
      return {
        http: simulated.http,
        outcome: {
          kind: 'result',
          value: simulated.result as unknown as OpenAIResponsesCompactionResultEx,
        },
      };
    }

    const collaboration = rewriteCollaborationShimPayload(normalizedPayload, facts.model);
    if (collaboration.kind === 'error') {
      return { http: null, outcome: { kind: 'error', error: collaboration.error } };
    }
    let nativePayload = collaboration.kind === 'rewritten' ? collaboration.payload : normalizedPayload;

    const hosted = await prepareHostedToolsRequest(nativePayload, facts.model, scope);
    if (hosted.kind === 'error') {
      return { http: null, outcome: { kind: 'error', error: hosted.error } };
    }
    if (hosted.kind === 'active') nativePayload = hosted.payload;

    nativePayload = applyDisableReasoningOnForcedToolChoice(nativePayload, facts.model.enabledFlags);
    nativePayload = applyNormalizeEmptyToolsToolChoice(nativePayload, facts.model.enabledFlags);
    nativePayload = applyStripPromptCacheKey(nativePayload, facts.model.enabledFlags);

    const restoreNativeResult = (result: OpenAIResponsesCompactionResultEx): OpenAIResponsesCompactionResultEx => (
      collaboration.kind === 'rewritten'
        ? restoreCollaborationCompactionOutput(result, collaboration.targetNamespace, collaboration.names)
        : result
    );

    if (!decryptFlagOn) {
      const answer = await scope.into.native({
        ...bodyBase,
        payload: nativePayload as CanonicalOpenAIResponsesCompactPayload,
      });
      if (answer.outcome.kind !== 'result') return answer;
      const restored = restoreNativeResult(answer.outcome.value);
      return restored === answer.outcome.value
        ? answer
        : { ...answer, outcome: { kind: 'result', value: restored } };
    }

    const nativeCall = scope.into.native({
      ...bodyBase,
      payload: nativePayload as CanonicalOpenAIResponsesCompactPayload,
    });
    let nativeSettled = false;
    let nativeHttp: HttpResponseFact | null;
    let nativeResult: OpenAIResponsesCompactionResultEx;
    try {
      const nativeAnswer = await nativeCall;
      nativeSettled = true;
      if (nativeAnswer.outcome.kind === 'error') {
        return { http: nativeAnswer.http, outcome: nativeAnswer.outcome };
      }
      nativeHttp = nativeAnswer.http;
      nativeResult = restoreNativeResult(nativeAnswer.outcome.value);
    } finally {
      if (nativeSettled) scope.discard(nativeCall);
      else scope.abort(nativeCall).discard();
    }

    const decrypted = await runDecryptCompactionOutput({
      originalModel: normalizedPayload.model,
      nativeResult: nativeResult as OpenAIResponsesCompactionResultEx & {
        readonly output: readonly OpenAIResponsesOutputItemEx[];
      },
      scope,
      runReplay: payload => scope.into.generate({ ...bodyBase, payload }),
    });
    if (decrypted.kind === 'error') {
      return { http: decrypted.http, outcome: { kind: 'error', error: decrypted.error } };
    }
    return {
      http: nativeHttp,
      outcome: { kind: 'result', value: decrypted.result },
    };
  },
});

export interface CreateOpenAIResponsesCompactEntryDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly body: ChatBodyPipeline<'openaiResponses'>;
}

export const createOpenAIResponsesCompactEntry = (
  deps: CreateOpenAIResponsesCompactEntryDeps,
): Entry<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> => {
  const nativeEgress = createCompactNativeEgress(deps.plugins);

  const pipeline = openaiResponsesCompactSpace.compose({
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseCompactHttpStage,
      encodeCompactHttpStage,
      openaiResponsesCompactSessionStage,
      createResolveCandidatesStage<'openaiResponsesCompact'>({
        name: 'openai-responses:compact:resolve-candidates',
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createResolveAffinityStage<'openaiResponsesCompact'>({
        name: 'openai-responses:compact:resolve-affinity',
        analyze: async (payload, scope) =>
          (await analyzeOpenAIResponsesAffinity(
            payload as unknown as CanonicalOpenAIResponsesPayload,
            scope.services.affinityCodec,
          )) as unknown as Awaited<ReturnType<typeof analyzeOpenAIResponsesAffinity>>,
        pickTargetApi: endpoints => openaiResponsesTarget.pick(endpoints),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createFailoverStage<'openaiResponsesCompact'>({
        name: 'openai-responses:compact:failover',
        source: 'attemptTargets',
      }),
      openaiResponsesCompactAffinityEgressStage,
    ],
    ending: compactDispatchStage,
    targets: {
      native: nativeEgress,
      generate: deps.body,
    },
  });

  return asEntry(pipeline);
};
