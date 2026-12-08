import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '../space.ts';
import { filterHeaders, required, type Step } from '@floway-dev/pipeline';

export type InboundHeaderMatcher = string | RegExp;

export const createHeaderFilterStage = (
  allowlist: readonly InboundHeaderMatcher[],
  name = 'upstream:filter-headers',
): Step<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> => {
  const exactNames = new Set<string>();
  const patterns: RegExp[] = [];
  for (const matcher of allowlist) {
    if (typeof matcher === 'string') exactNames.add(matcher.toLowerCase());
    else patterns.push(matcher);
  }

  return upstreamBaseSpace.stage.step({
    name,
    request: {
      needs: { 'http.headers': required },
      provides: { 'http.headers': required },
    },
    execute: async (facts, scope) => {
      const filtered = filterHeaders(facts['http.headers'], headerName => {
        const lower = headerName.toLowerCase();
        if (exactNames.has(lower)) return true;
        for (const pattern of patterns) {
          pattern.lastIndex = 0;
          if (pattern.test(lower)) return true;
        }
        return false;
      });
      return await scope.next({
        ...facts,
        'http.headers': filtered,
      });
    },
  });
};
