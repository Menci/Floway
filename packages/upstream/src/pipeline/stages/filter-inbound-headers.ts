import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '../space.ts';
import { filterHeaders, required, type Step } from '@floway-dev/pipeline';

export interface FilterInboundHeadersStageOptions {
  readonly name?: string;
  readonly allow: readonly (string | RegExp)[];
}

// Projects `inbound.http.headers` onto initial `outbound.http.headers` through
// a static allowlist so downstream stages operate solely on outbound headers.
export const createFilterInboundHeadersStage = (
  options: FilterInboundHeadersStageOptions,
): Step<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> => {
  const exactNames = new Set<string>();
  const patterns: RegExp[] = [];
  for (const entry of options.allow) {
    if (typeof entry === 'string') {
      exactNames.add(entry.toLowerCase());
    } else {
      patterns.push(entry);
    }
  }

  const isAllowed = (name: string): boolean => {
    const lower = name.toLowerCase();
    if (exactNames.has(lower)) return true;
    for (const pattern of patterns) {
      if (pattern.test(lower)) return true;
    }
    return false;
  };

  return upstreamBaseSpace.stage.step({
    name: options.name ?? 'upstream:filter-inbound-headers',
    request: {
      needs: { 'inbound.http.headers': required },
      consumes: ['inbound.http.headers'],
      provides: { 'outbound.http.headers': required },
    },
    execute: async (req, scope) => {
      const { 'inbound.http.headers': inboundHeaders, ...rest } = req;
      return await scope.next({
        ...rest,
        'outbound.http.headers': filterHeaders(inboundHeaders, name => isAllowed(name)),
      });
    },
  });
};
