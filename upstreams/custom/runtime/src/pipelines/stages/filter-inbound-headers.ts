import { parseCustomConfigFromSnapshot } from '../../config.ts';
import {
  defineStep,
  getHeaders,
  required,
  type HttpHeaderEntry,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { UpstreamSnapshot } from '@floway-dev/upstream';
import { CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST } from '@floway-dev/upstream/client-profiles';

// Evaluates operator ingress header rules in declared order, emitting
// configured literals and allowlisted inbound headers as initial outbound headers.
const filterInboundHeadersStage = (anthropicMessages: boolean) => defineStep({
  name: 'custom:filter-inbound-headers',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    consumes: ['inbound.http.headers'],
    provides: {
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  execute: async (req, scope) => {
    const config = parseCustomConfigFromSnapshot(req.upstream);
    const { 'inbound.http.headers': inboundHeaders, ...rest } = req;
    const outboundHeaders: HttpHeaderEntry[] = [];
    const ruleKeys = new Set(config.ingressHeadersRules.map(rule => rule.key.toLowerCase()));
    if (anthropicMessages && config.clientProfile === 'claude-code') {
      for (const [name, value] of inboundHeaders) {
        const lower = name.toLowerCase();
        if (ruleKeys.has(lower)) continue;
        if (CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST.some(allowed => typeof allowed === 'string' ? allowed === lower : allowed.test(lower))) {
          outboundHeaders.push([name, value]);
        }
      }
    }
    for (const rule of config.ingressHeadersRules) {
      const key = rule.key.toLowerCase();
      if (rule.value !== null) {
        outboundHeaders.push([key, rule.value]);
      } else {
        for (const clientValue of getHeaders(inboundHeaders, key)) {
          outboundHeaders.push([key, clientValue]);
        }
      }
    }
    return await scope.next({
      ...rest,
      'outbound.http.headers': outboundHeaders,
    });
  },
});

export const customFilterInboundHeadersStage = filterInboundHeadersStage(false);
export const customAnthropicMessagesFilterInboundHeadersStage = filterInboundHeadersStage(true);
