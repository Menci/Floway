import { parseClaudeCodeQuotaHeaders } from '../../../../quota.ts';
import type { ClaudeCodeService } from '../../../../service.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { filterHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamSnapshot } from '@floway-dev/upstream';

export const createObserveQuotaStage = (service: ClaudeCodeService) => claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.observe-quota',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { http: required<HttpResponseFact | null>() },
      provides: {},
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    const { http } = answer;
    if (http === null || ((http.status < 200 || http.status >= 300) && http.status !== 429)) return answer;

    const headers = new Headers();
    for (const [name, value] of filterHeaders(http.headers, name => name.startsWith('anthropic-ratelimit-'))) {
      if (typeof value !== 'string') throw new TypeError(`Claude Code quota response header ${name} must be a string`);
      headers.append(name, value);
    }
    const snapshot = parseClaudeCodeQuotaHeaders(headers);
    if (Object.keys(snapshot.raw).length === 0) return answer;

    const { id } = facts.upstream;
    const modelId = facts.model.upstreamModelId;
    const fetchedAt = Date.now();
    scope.detach(async ({ log }) => {
      try {
        await service.persistQuota(id, modelId, snapshot, fetchedAt, log);
      } catch (error) {
        log.withField('upstream_id', id).withError(error).warn('claude_code_quota_persist_failed');
        throw error;
      }
    });
    return answer;
  },
});
