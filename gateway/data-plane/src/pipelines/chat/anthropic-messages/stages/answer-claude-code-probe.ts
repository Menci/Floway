import { readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineStep,
  getHeader,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
  createAnthropicMessagesUsage,
  generateAnthropicId,
  toAnthropicMessagesUsageDelta,
} from '@floway-dev/protocols/anthropic-messages';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Claude Code issues one-token probes (`Hi` for `/model` validation, `test` for
// credential checks) that fail on OpenAI Responses (`max_output_tokens >= 16`).
// Answering in-place before upstream dispatch keeps probes unbilled and avoids
// synthetic upstream calls.
const CLAUDE_CODE_USER_AGENT = /^claude-cli\/\d+\.\d+\.\d+/i;
const PROBE_PROMPTS: ReadonlySet<string> = new Set(['Hi', 'test']);

const soleUserPromptOf = (payload: AnthropicMessagesPayload<TextValue>): string | null => {
  if (payload.messages.length !== 1) return null;
  const message = payload.messages[0]!;
  if (message.role !== 'user') return null;
  const { content } = message;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const block = content[0]!;
  return block.type === 'text' && typeof block.text === 'string' ? block.text : null;
};

const isClaudeCodeProbe = (payload: AnthropicMessagesPayload<TextValue>, headers: HttpHeaders): boolean => {
  if (readSafeJsonInteger(payload.max_tokens) !== 1) return false;
  if (payload.tools !== undefined) return false;
  const userAgent = getHeader(headers, 'user-agent');
  if (userAgent === undefined) return false;
  if (!CLAUDE_CODE_USER_AGENT.test(userAgent)) return false;
  const prompt = soleUserPromptOf(payload);
  return prompt !== null && PROBE_PROMPTS.has(prompt);
};

export const answerClaudeCodeProbeStage = defineStep({
  name: 'gateway:anthropic-messages:answer-claude-code-probe',
  request: {
    needs: {
      'inbound.http.headers': required<HttpHeaders>(),
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessages'>>(),
  },
  execute: async (req, scope) => {
    if (!isClaudeCodeProbe(req.payload, req['inbound.http.headers'])) {
      return await scope.next(req);
    }
    const model = req.model.id;
    const stream = createStream(scope, () => (async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, OperationStreamError>> {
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
      response: operationOk({ status: 200, headers: [] }, stream),
    };
  },
});
