import { anthropicMessagesFacts } from './encode-http.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  createComputeUsageStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
import {
  applyRulesToAnthropicMessages,
  createStreamCompletenessStage,
  defineAffinityRequest,
  incompatibleReasoningParts,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../common/index.ts';
import {
  getHeader,
  ok,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  anthropicMessagesUsageSnapshot,
  createAnthropicMessagesUsage,
  generateAnthropicId,
  mergeAnthropicMessagesUsageSnapshot,
  splitAnthropicMessagesCacheCreationTokens,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesAssistantContentBlock,
  type AnthropicMessagesAssistantMessage,
  type AnthropicMessagesMessage,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesSystemMessage,
  type AnthropicMessagesUsageSnapshot,
} from '@floway-dev/protocols/anthropic-messages';
import { billableServiceTier, type BillableUsage } from '@floway-dev/protocols/common';
import {
  hasFlag,
  type AnthropicMessagesUpstreamPayload,
  type FlagId,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

// ── Affinity ingress ──────────────────────────────────────────────────────────

interface AnthropicMessagesBlobLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

export const analyzeAnthropicMessagesAffinity = async (
  upstreamPayload: AnthropicMessagesUpstreamPayload,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<AnthropicMessagesUpstreamPayload>> => {
  const payload = upstreamPayload.body;
  const locations: AnthropicMessagesBlobLocation[] = [];
  for (const [messageIndex, message] of payload.messages.entries()) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '') {
        locations.push({
          messageIndex,
          blockIndex,
          decoded: await codec.unwrap(block.signature, 'anthropic-messages.thinking.signature'),
        });
      } else if (block.type === 'redacted_thinking') {
        locations.push({
          messageIndex,
          blockIndex,
          decoded: await codec.unwrap(block.data, 'anthropic-messages.redacted_thinking.data'),
        });
      }
    }
  }

  if (locations.length === 0) {
    return defineAffinityRequest([], () => ({
      kind: 'accepted',
      degrades: false,
      preferred: true,
      materialize: () => upstreamPayload,
    }));
  }

  const locationsByMessage = Map.groupBy(locations, location => location.messageIndex);
  return defineAffinityRequest([], candidate => {
    const messages = [...locationsByMessage].map(([messageIndex, messageLocations]) => {
      const { content } = payload.messages[messageIndex]!;
      if (!Array.isArray(content)) throw new Error('Anthropic Messages affinity expected content blocks');
      const projections = new Map(
        messageLocations.map(({ blockIndex, decoded }) => [blockIndex, projectOptionalAffinityBlob(decoded, candidate)]),
      );
      // Thinking can only be replayed with its original upstream signature.
      // https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
      const dropped = incompatibleReasoningParts(content, projections, block => block.type === 'thinking');
      return { messageIndex, projections, dropped };
    });
    const messagePlan = new Map(messages.map(entry => [entry.messageIndex, entry]));
    const projections = messages.flatMap(message => [...message.projections.values()]);

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
      materialize: () => {
        const nextMessages: AnthropicMessagesMessage[] = [];
        for (const [messageIndex, message] of payload.messages.entries()) {
          const plan = messagePlan.get(messageIndex);
          if (plan === undefined) {
            nextMessages.push(message);
            continue;
          }
          const assistantMessage = message as AnthropicMessagesAssistantMessage;
          if (!Array.isArray(assistantMessage.content)) {
            nextMessages.push(message);
            continue;
          }
          const nextContent = assistantMessage.content.flatMap<AnthropicMessagesAssistantContentBlock>((block, blockIndex) => {
            if (plan.dropped.has(blockIndex)) return [];
            const projection = plan.projections.get(blockIndex);
            if (projection === undefined) return [block as AnthropicMessagesAssistantContentBlock];
            if (block.type === 'redacted_thinking') {
              return projection.kind === 'preserve'
                ? [{ ...block, data: projection.value } as AnthropicMessagesAssistantContentBlock]
                : [];
            }
            if (block.type !== 'thinking') {
              throw new Error('Anthropic Messages affinity location no longer points at thinking');
            }
            if (projection.kind === 'preserve') {
              return [{ ...block, signature: projection.value } as AnthropicMessagesAssistantContentBlock];
            }
            const { signature: _signature, ...unsigned } = block;
            return [unsigned as AnthropicMessagesAssistantContentBlock];
          });
          if (nextContent.length > 0) {
            nextMessages.push({ ...assistantMessage, content: nextContent });
          }
        }
        return {
          ...upstreamPayload,
          body: {
            ...payload,
            messages: nextMessages,
          },
        };
      },
    };
  });
};

// ── Claude Code one-token probe short-circuit ─────────────────────────────────

// Claude Code issues one-token probes (`Hi` for `/model` validation, `test` for
// credential checks) that fail on OpenAI Responses (`max_output_tokens >= 16`).
// Answering in-place before upstream dispatch keeps probes unbilled and avoids
// synthetic upstream calls.
const CLAUDE_CODE_USER_AGENT = /^claude-cli\/\d+\.\d+\.\d+/i;
const PROBE_PROMPTS: ReadonlySet<string> = new Set(['Hi', 'test']);

const soleUserPromptOf = (payload: AnthropicMessagesPayload): string | null => {
  if (payload.messages.length !== 1) return null;
  const message = payload.messages[0]!;
  if (message.role !== 'user') return null;
  const { content } = message;
  if (typeof content === 'string') return content;
  if (content.length !== 1) return null;
  const block = content[0]!;
  return block.type === 'text' ? block.text : null;
};

export const isClaudeCodeProbe = (payload: AnthropicMessagesPayload, headers: HttpHeaders): boolean => {
  if (payload.max_tokens !== 1) return false;
  if (payload.tools !== undefined) return false;
  const rawUserAgent = getHeader(headers, 'user-agent');
  if (rawUserAgent === undefined) return false;
  const userAgent = unwrapSecret(rawUserAgent);
  if (!CLAUDE_CODE_USER_AGENT.test(userAgent)) return false;
  const prompt = soleUserPromptOf(payload);
  return prompt !== null && PROBE_PROMPTS.has(prompt);
};

export const answerClaudeCodeProbeStage = anthropicMessagesFacts.defineStage({
  name: 'anthropic-messages:answer-claude-code-probe',
  through: {
    request: {
      needs: {
        'http.headers': required,
        model: required,
        payload: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    if (!isClaudeCodeProbe(facts.payload.body, facts['http.headers'])) {
      return await scope.next(facts);
    }
    const model = facts.model.id;
    const stream = scope.createStream(() => (async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>> {
      yield ok({
        type: 'message_start',
        message: {
          id: generateAnthropicId('msg'),
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_details: null,
          container: null,
          diagnostics: null,
          stop_sequence: null,
          usage: createAnthropicMessagesUsage(0, 0),
        },
      });
      yield ok({
        type: 'message_delta',
        delta: {
          container: null,
          stop_reason: 'max_tokens',
          stop_details: null,
          stop_sequence: null,
        },
        usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(0, 0)),
      });
      yield ok({ type: 'message_stop' });
    })());

    return {
      http: null,
      outcome: { kind: 'stream', stream },
    };
  },
});

// ── Immutable request shaping ─────────────────────────────────────────────────

const BILLING_HEADER_LINE_RE = /x-anthropic-billing-header[^\n]*/g;
const CCH_HASH_RE = /cch=[0-9a-f]{5,};?/gi;
// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';

const stripBillingText = (text: string): string =>
  text.replace(BILLING_HEADER_LINE_RE, '').replace(CCH_HASH_RE, '').trim();

export const stripBillingAttributionFromPayload = (
  upstreamPayload: AnthropicMessagesUpstreamPayload,
  flags: readonly FlagId[],
): AnthropicMessagesUpstreamPayload => {
  if (!hasFlag(flags, 'strip-billing-attribution')) return upstreamPayload;
  const anthropicBeta = upstreamPayload.anthropicBeta.filter(beta => beta !== CLAUDE_CODE_BETA);
  const { body } = upstreamPayload;

  let nextBody = body;
  if (typeof body.system === 'string') {
    const system = stripBillingText(body.system);
    const { system: _system, ...rest } = body;
    nextBody = system.length > 0 ? { ...rest, system } : rest;
  } else if (Array.isArray(body.system)) {
    const system = body.system
      .map(block => ({ ...block, text: stripBillingText(block.text) }))
      .filter(block => block.text.length > 0);
    const { system: _system, ...rest } = body;
    nextBody = system.length > 0 ? { ...rest, system } : rest;
  }

  return { body: nextBody, anthropicBeta };
};

export const disableReasoningOnForcedToolChoice = (
  payload: AnthropicMessagesPayload,
  flags: readonly FlagId[],
): AnthropicMessagesPayload => {
  if (!hasFlag(flags, 'disable-reasoning-on-forced-tool-choice')) return payload;
  const type = payload.tool_choice?.type;
  if (type !== 'tool' && type !== 'any') return payload;

  const { output_config, ...rest } = payload;
  const next: AnthropicMessagesPayload = { ...rest, thinking: { type: 'disabled' as const } };
  if (output_config !== undefined) {
    const { effort: _effort, ...remaining } = output_config;
    if (Object.keys(remaining).length > 0) next.output_config = remaining;
  }
  return next;
};

export const normalizeEmptyToolsToolChoice = (
  payload: AnthropicMessagesPayload,
  flags: readonly FlagId[],
): AnthropicMessagesPayload => {
  if (!hasFlag(flags, 'empty-tools-tool-choice-none')) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return { ...payload, tool_choice: { type: 'none' } };
};

const SERVER_TOOL_RESULT_TYPES = new Set([
  'advisor_tool_result',
  'bash_code_execution_tool_result',
  'code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'web_fetch_tool_result',
  'web_search_tool_result',
]);

const isDirectiveOnlySystemMessage = (message: AnthropicMessagesSystemMessage): boolean =>
  Array.isArray(message.content) && message.content.length === 0 && message.output_config != null;

const assistantEndsWithServerToolResult = (
  message: AnthropicMessagesMessage | undefined,
): message is AnthropicMessagesAssistantMessage => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
};

// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#limitations
const disallowedContentSystemMessageIndexes = (
  messages: readonly AnthropicMessagesMessage[],
): ReadonlySet<number> => {
  const invalid = new Set<number>();

  for (let start = 0; start < messages.length;) {
    if (messages[start]?.role !== 'system') {
      start += 1;
      continue;
    }

    let end = start + 1;
    while (messages[end]?.role === 'system') end += 1;
    const group = messages.slice(start, end) as AnthropicMessagesSystemMessage[];
    const contentIndexes = group.flatMap((message, offset) =>
      isDirectiveOnlySystemMessage(message) ? [] : [start + offset]);
    if (contentIndexes.length > 0) {
      const previous = messages[start - 1];
      const next = messages[end];
      const validPrevious = previous?.role === 'user' || assistantEndsWithServerToolResult(previous);
      const validNext = next === undefined || next.role === 'assistant';
      if (!validPrevious || !validNext) {
        for (const index of contentIndexes) invalid.add(index);
      }
    }
    start = end;
  }

  return invalid;
};

export const applyAnthropicRoleCompatibility = (
  payload: AnthropicMessagesPayload,
  flags: readonly FlagId[],
): AnthropicMessagesPayload => {
  const rewriteAllSystem = hasFlag(flags, 'rewrite-mid-conv-system-to-user');
  const rewriteDisallowedSystem = hasFlag(flags, 'rewrite-disallowed-mid-conv-system-to-user');
  if (!rewriteAllSystem && !rewriteDisallowedSystem) return payload;

  const disallowedIndexes = rewriteDisallowedSystem
    ? disallowedContentSystemMessageIndexes(payload.messages)
    : new Set<number>();

  return {
    ...payload,
    messages: payload.messages.map((message, index) =>
      message.role === 'system' && (rewriteAllSystem || disallowedIndexes.has(index))
        ? { role: 'user' as const, content: message.content }
        : message),
  };
};

export const shapeAnthropicMessagesSharedPayload = (
  upstreamPayload: AnthropicMessagesUpstreamPayload,
  modelId: string,
  flags: readonly FlagId[],
): AnthropicMessagesUpstreamPayload => {
  const withModel: AnthropicMessagesUpstreamPayload = upstreamPayload.body.model === modelId
    ? upstreamPayload
    : { ...upstreamPayload, body: { ...upstreamPayload.body, model: modelId } };
  const stripped = stripBillingAttributionFromPayload(withModel, flags);
  const withoutReasoning = disableReasoningOnForcedToolChoice(stripped.body, flags);
  const normalizedTools = normalizeEmptyToolsToolChoice(withoutReasoning, flags);
  return normalizedTools === stripped.body
    ? stripped
    : { ...stripped, body: normalizedTools };
};

export const anthropicMessagesShapeBodyStage = anthropicMessagesFacts.defineStage({
  name: 'anthropic-messages:shape-body',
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
  },
  execute: async (facts, scope) => {
    const shaped = shapeAnthropicMessagesSharedPayload(
      facts.payload,
      facts.model.id,
      facts.model.enabledFlags,
    );
    return await scope.next(shaped === facts.payload ? facts : { ...facts, payload: shaped });
  },
});

export const anthropicMessagesShapeEgressStage = anthropicMessagesFacts.defineStage({
  name: 'anthropic-messages:shape-egress',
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
    let body = applyAnthropicRoleCompatibility(facts.payload.body, facts.model.enabledFlags);
    if (facts.candidate.rules !== undefined) {
      body = applyRulesToAnthropicMessages(body, facts.candidate.rules);
    }
    const payload = body === facts.payload.body ? facts.payload : { ...facts.payload, body };
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

// ── Usage metering & stream completeness ──────────────────────────────────────

// Anthropic reports `input_tokens` exclusive of both cache buckets already,
// and splits cache creation by TTL — the two rates we are billed at.
export const billableUsageFromAnthropicMessagesUsage = (
  usage: AnthropicMessagesUsageSnapshot,
): BillableUsage | null => {
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return null;
  const { cacheWrite, cacheWrite1h } = splitAnthropicMessagesCacheCreationTokens(usage);
  const tier = billableServiceTier(usage.speed) ?? billableServiceTier(usage.service_tier);
  return {
    input: usage.input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite,
    cacheWrite1h,
    output: usage.output_tokens ?? 0,
    ...(tier !== null ? { tier } : {}),
  };
};

export const anthropicMessagesComputeUsageStage = createComputeUsageStage<'anthropicMessages'>({
  name: 'anthropic-messages:compute-usage',
  createStreamAccumulator: ctx => {
    let merged = anthropicMessagesUsageSnapshot();
    let latestBillable: BillableUsage | null = null;

    return {
      observe: event => {
        if (event.type === 'message_start') {
          merged = anthropicMessagesUsageSnapshot(event.message.usage);
          const reported = billableUsageFromAnthropicMessagesUsage(merged);
          if (reported !== null) latestBillable = reported;
        } else if (event.type === 'message_delta' && event.usage !== undefined) {
          merged = mergeAnthropicMessagesUsageSnapshot(merged, event.usage);
          const reported = billableUsageFromAnthropicMessagesUsage(merged);
          if (reported !== null) latestBillable = reported;
        }
      },
      finish: ({ completedNormally }) => {
        if (latestBillable !== null) {
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
});

export const anthropicMessagesStreamCompletenessStage = createStreamCompletenessStage<'anthropicMessages'>({
  name: 'anthropic-messages:stream-completeness',
  missingTerminalMessage: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  createTracker: () => {
    let complete = false;
    return {
      observe: event => {
        if (event.type === 'message_stop' || event.type === 'error') {
          complete = true;
        }
      },
      isComplete: () => complete,
    };
  },
});
