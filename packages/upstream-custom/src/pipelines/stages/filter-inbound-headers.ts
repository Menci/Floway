import { parseCustomConfigFromSnapshot } from '../lib/config.ts';
import {
  getHeaders,
  required,
  type HttpHeaderEntry,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Evaluates operator ingress header rules in declared order, emitting
// configured literals and allowlisted inbound headers as initial outbound headers.
export const customFilterInboundHeadersStage: Step<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
> = upstreamBaseSpace.stage.step({
  name: 'custom:filter-inbound-headers',
  request: {
    needs: {
      upstream: required,
      'inbound.http.headers': required,
    },
    consumes: ['inbound.http.headers'],
    provides: {
      'outbound.http.headers': required,
    },
  },
  execute: async (req, scope) => {
    const config = parseCustomConfigFromSnapshot(req.upstream);
    const { 'inbound.http.headers': inboundHeaders, ...rest } = req;
    const outboundHeaders: HttpHeaderEntry[] = [];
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
