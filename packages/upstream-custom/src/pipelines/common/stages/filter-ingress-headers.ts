import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../../config.ts';
import { filterHeaders, required } from '@floway-dev/pipeline';
import { upstreamBaseSpace, type UpstreamSnapshot } from '@floway-dev/upstream';

const configFromSnapshot = (upstream: UpstreamSnapshot): CustomUpstreamConfig => {
  if (upstream.kind !== 'custom') throw new Error(`Expected custom upstream record, got ${upstream.kind}`);
  return parseCustomUpstreamConfig(upstream.config);
};

// Admission only carries inbound headers whose value comes from the client
// (`value === null`). A configured rule supplies its own value when building
// the outbound HTTP request, so the client's copy is neither admitted nor
// forwarded.
export const filterCustomIngressHeadersStage = upstreamBaseSpace.stage.step({
  name: 'custom:filter-ingress-headers',
  request: {
    needs: {
      'inbound.headers': required,
      upstream: required,
    },
    provides: {
      'inbound.headers': required,
    },
  },
  execute: async (req, scope) => {
    const config = configFromSnapshot(req.upstream);
    const allowed = new Set<string>();
    for (const rule of config.ingressHeadersRules) {
      if (rule.value === null) allowed.add(rule.key);
    }
    const filtered = allowed.size === 0
      ? []
      : filterHeaders(req['inbound.headers'], name => allowed.has(name.toLowerCase()));
    return await scope.next({
      ...req,
      'inbound.headers': filtered,
    });
  },
});
