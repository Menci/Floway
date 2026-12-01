import type { ClaudeCodeService } from '../../../../service.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

// https://github.com/anthropics/claude-code/issues/8327
const ORG_DISABLED_400_SENTINEL = 'organization has been disabled';
// https://github.com/anthropics/claude-code/issues/68370
const ORG_BANNED_403_SENTINEL = 'oauth authentication is currently not allowed';
const MAX_SENTINEL_BODY_BYTES = 64 * 1024;

const detectSentinel = (status: 400 | 403, body: unknown): string | null => {
  if (!isJsonObject(body) || !isJsonObject(body.error)) return null;
  const { type, message } = body.error;
  if (typeof message !== 'string') return null;
  const lowered = message.toLowerCase();
  if (status === 400 && type === 'invalid_request_error' && lowered.includes(ORG_DISABLED_400_SENTINEL)) {
    return `Organization disabled by Anthropic — re-import will not recover; contact support: ${message}`;
  }
  if (status === 403 && type === 'permission_error' && lowered.includes(ORG_BANNED_403_SENTINEL)) {
    return `Organization banned from OAuth by Anthropic — re-import will not recover; contact support: ${message}`;
  }
  return null;
};

export const createObserveSentinelStage = (service: ClaudeCodeService) => claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.observe-sentinel',
  through: {
    request: {
      needs: { upstream: required<UpstreamSnapshot>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: { http: required<HttpResponseFact | null>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome !== undefined) return answer;
    const { http } = answer;
    if (http === null || (http.status !== 400 && http.status !== 403)) return answer;
    const { status, body } = http;
    const { id } = facts.upstream;
    if (body === null) {
      scope.log.withFields({ upstream_id: id, upstream_status: status, body_snippet: '' }).warn('claude_code_unparseable_error_body');
      return answer;
    }
    if (body instanceof Uint8Array) throw new TypeError('Claude Code sentinel observer requires an unopened HTTP body stream');

    const observed = scope.wrapStream(body, async function* (inner, producer) {
      let bytesSeen = 0;
      let text = '';
      let failed = false;
      const decoder = new TextDecoder();
      const log = producer.log.withFields({ upstream_id: id, upstream_status: status });
      for await (const item of producer.read(inner)) {
        if (!item.ok) {
          failed = true;
          if (!producer.signal.aborted) {
            log.withError(item.error.cause).warn('claude_code_terminal_sentinel_body_read_failed');
          }
        } else if (bytesSeen <= MAX_SENTINEL_BODY_BYTES) {
          bytesSeen += item.value.byteLength;
          if (bytesSeen <= MAX_SENTINEL_BODY_BYTES) {
            text += decoder.decode(item.value, { stream: true });
          } else {
            text = '';
            log.withField('limit_bytes', MAX_SENTINEL_BODY_BYTES).warn('claude_code_terminal_sentinel_body_too_large');
          }
        }
        yield item;
      }
      if (failed || bytesSeen > MAX_SENTINEL_BODY_BYTES) return;

      text += decoder.decode();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        log.withField('body_snippet', text.slice(0, 256)).warn('claude_code_unparseable_error_body');
        return;
      }
      const message = detectSentinel(status, parsed);
      if (message === null) return;
      producer.detach(async ({ log: workerLog }) => {
        try {
          await service.persistSentinel(id, message, status, workerLog);
        } catch (error) {
          workerLog.withFields({ upstream_id: id, upstream_status: status }).withError(error).warn('claude_code_terminal_sentinel_persist_failed');
          throw error;
        }
      });
    });
    return { ...answer, http: { ...http, body: observed } };
  },
});
