import { assertCustomUpstreamRecord, type CustomIngressHeaderRule } from '../../../config.ts';
import type { HttpHeaderEntry, HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { upstreamBaseFacts, type UpstreamSnapshot } from '@floway-dev/upstream';

// Rebuilds outbound headers solely from the upstream's configured ingress rules:
// unlisted inbound headers are dropped, passthrough rules (`value: null`) replay
// client values in order, and configured rules remain plain strings.
export const applyCustomIngressHeaderRules = (
  inbound: HttpHeaders,
  rules: readonly CustomIngressHeaderRule[],
): HttpHeaders => {
  const valuesByKey = new Map<string, (string | null)[]>();
  for (const rule of rules) {
    const values = valuesByKey.get(rule.key);
    if (values !== undefined) values.push(rule.value);
    else valuesByKey.set(rule.key, [rule.value]);
  }

  const resolved: HttpHeaderEntry[] = [];
  for (const [key, values] of valuesByKey) {
    let admitted: HttpHeaderEntry[] | undefined;
    for (const value of values) {
      if (value !== null) {
        resolved.push([key, value]);
      } else {
        admitted ??= inbound.filter(([name]) => name.toLowerCase() === key);
        for (const [, inboundValue] of admitted) {
          resolved.push([key, inboundValue]);
        }
      }
    }
  }
  return resolved;
};

export const customIngressHeaderRulesStage = upstreamBaseFacts.defineStage({
  name: 'custom-ingress-header-rules',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const { config } = assertCustomUpstreamRecord(facts.upstream);
    return await scope.next({
      ...facts,
      'http.headers': applyCustomIngressHeaderRules(facts['http.headers'], config.ingressHeadersRules),
    });
  },
});
