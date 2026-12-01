import { kimiCodeCommonFacts } from '../facts.ts';
import { kimiCodeConfig } from '../lib/request.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required, secret, transform } from '@floway-dev/pipeline';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const kimiCodeAuthStage = kimiCodeCommonFacts.defineStage({
  name: 'kimi-code.auth',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
      },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => {
      const { apiKey } = kimiCodeConfig(facts.upstream);
      const authorization = secret(apiKey).map(value => `Bearer ${value}`);
      return {
        ...facts,
        'http.headers': setHeader(facts['http.headers'], 'authorization', authorization),
      };
    },
  })),
});
