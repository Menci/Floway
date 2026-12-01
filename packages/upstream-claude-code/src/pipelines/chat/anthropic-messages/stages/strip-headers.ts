import { CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST } from '../../../../headers.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { required, transform } from '@floway-dev/pipeline';

export const stripHeaders = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.strip-headers',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => ({
      ...facts,
      'http.headers': filterHeaders(facts['http.headers'], name =>
        name === 'anthropic-beta' || CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST.some(rule =>
          typeof rule === 'string' ? rule === name : rule.test(name))),
    }),
  })),
});
