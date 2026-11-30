import { isClaudeCodeShapedRequest } from '../../../../detection.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required, transform } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

export const detectShape = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.detect-shape',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        payload: required<AnthropicMessagesPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { 'claudeCode.shaped': required<boolean>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => {
      const headers = new Headers();
      for (const [name, value] of facts['http.headers']) {
        if (typeof value !== 'string') throw new TypeError(`Claude Code fingerprint requires a plain ${name} header`);
        headers.append(name, value);
      }
      const shaped = isClaudeCodeShapedRequest({
        headers,
        body: { ...facts.payload, model: facts.model.id },
      });
      return { ...facts, 'claudeCode.shaped': shaped };
    },
  })),
});
