import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { recordUsageEntry, telemetryModelIdentity } from '../../../common/lib/usage.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { anthropicMessagesGenerateTarget } from '../lib/request-shaping.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  generateAnthropicId,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { finiteJsonNumberValue, isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import type { AnthropicMessagesRequestPayload, UpstreamOutcome } from '@floway-dev/upstream';

const CLAUDE_CODE_USER_AGENT = /^claude-cli\/\d+\.\d+\.\d+/i;
const PROBE_PROMPTS: ReadonlySet<string> = new Set(['Hi', 'test']);

const soleUserPromptOf = (body: AnthropicMessagesPayload): string | null => {
  if (!Array.isArray(body.messages) || body.messages.length !== 1) return null;
  const message = body.messages[0];
  if (!isJsonObject(message) || message.role !== 'user') return null;
  const { content } = message;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const block = content[0];
  return isJsonObject(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : null;
};

const isClaudeCodeProbe = (body: AnthropicMessagesPayload, headers: HttpHeaders): boolean => {
  if (finiteJsonNumberValue(body.max_tokens) !== 1) return false;
  if (body.tools !== undefined) return false;
  const userAgent = getHeader(headers, 'user-agent');
  if (userAgent === undefined || !CLAUDE_CODE_USER_AGENT.test(userAgent)) return false;
  const prompt = soleUserPromptOf(body);
  return prompt !== null && PROBE_PROMPTS.has(prompt);
};

// Answers Claude Code's 1-token model-validation / credential probes locally
// without dialing upstream (OpenAI Responses floors `max_output_tokens` at 16).
// Records a zero-usage row for dashboard visibility and emits no performance sample.
export const answerClaudeCodeProbeStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:answer-claude-code-probe',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        candidate: required<ModelCandidate>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        targetApi: optional<ChatTargetApi>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
  execute: async (facts, scope) => {
    if (!isClaudeCodeProbe(facts.payload.body, facts['http.headers'])) {
      return await scope.next(facts);
    }

    const model = facts.candidate.model.id;
    const modelIdentity = telemetryModelIdentity(facts.candidate, facts.candidate.model.id);
    const zeroEntry: UsageEntry = {
      modelIdentity,
      billableUsage: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 },
    };

    scope.detach(async worker => {
      await recordUsageEntry(worker.services.gatewayRepo, facts.auth.apiKey.id, zeroEntry);
    });

    const stream = scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
      yield {
        ok: true,
        value: {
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
        },
      };
      yield {
        ok: true,
        value: {
          type: 'message_delta',
          delta: { container: null, stop_reason: 'max_tokens', stop_details: null, stop_sequence: null },
          usage: toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(0, 0)),
        },
      };
      yield {
        ok: true,
        value: { type: 'message_stop' },
      };
    });

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [zeroEntry]);
    const targetApi = facts.targetApi ?? anthropicMessagesGenerateTarget.pick(facts.candidate.model.endpoints);

    return {
      http: null,
      outcome: { kind: 'stream', stream },
      selectedCandidate: {
        upstream: facts.candidate.upstream,
        model: facts.candidate.model,
        targetApi,
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      },
      usage,
    };
  },
});
