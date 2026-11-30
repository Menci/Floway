import type { CustomAuthStyle } from '../../../config.ts';
import { customConfig } from '../lib/config.ts';
import { applyIngressHeaderRules } from '../lib/headers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required, transform } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamOperation, type UpstreamSnapshot } from '@floway-dev/upstream';

export const createFilterIngressHeadersStage = <Op extends UpstreamOperation>(auth: CustomAuthStyle) => {
  const { defineStage } = upstreamFactsFor<Op>();
  return defineStage({
    name: 'custom.filterIngressHeaders',
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
        },
        provides: {
          'http.headers': required<HttpHeaders>(),
        },
        consumes: [],
      },
      response: {
        needs: {},
        provides: {},
        consumes: [],
      },
    },
    execute: transform(() => ({
      request: facts => ({
        ...facts,
        'http.headers': applyIngressHeaderRules(facts['http.headers'], customConfig(facts.upstream), auth),
      }),
    })),
  });
};
