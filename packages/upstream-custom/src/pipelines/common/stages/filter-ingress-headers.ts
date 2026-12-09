import { customBaseSpace } from '../../space.ts';
import { filterHeaders, required } from '@floway-dev/pipeline';

// Admission only carries inbound headers whose value comes from the client
// (`value === null`). A configured rule supplies its own value when building
// the outbound HTTP request, so the client's copy is neither admitted nor
// forwarded.
export const filterCustomIngressHeadersStage = customBaseSpace.stage.step({
  name: 'custom:filter-ingress-headers',
  request: {
    needs: {
      'inbound.headers': required,
      'custom.config': required,
    },
    provides: {
      'inbound.headers': required,
    },
  },
  execute: async (req, scope) => {
    const allowed = new Set<string>();
    for (const rule of req['custom.config'].ingressHeadersRules) {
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
