import {
  defineStep,
  filterHeaders,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';

export interface FilterInboundHeadersStageOptions {
  readonly name?: string;
  readonly allow: readonly (string | RegExp)[];
}

// Projects `inbound.http.headers` onto initial `outbound.http.headers` through
// a static allowlist so downstream stages operate solely on outbound headers.
export const createFilterInboundHeadersStage = (options: FilterInboundHeadersStageOptions) => {
  const exactNames = new Set(options.allow.filter((e): e is string => typeof e === 'string').map(s => s.toLowerCase()));
  const patterns = options.allow.filter((e): e is RegExp => typeof e !== 'string');
  const isAllowed = (name: string): boolean => {
    const lower = name.toLowerCase();
    return exactNames.has(lower) || patterns.some(pattern => pattern.test(lower));
  };

  return defineStep({
    name: options.name ?? 'upstream:filter-inbound-headers',
    request: {
      needs: { 'inbound.http.headers': required<HttpHeaders>() },
      consumes: ['inbound.http.headers'],
      provides: { 'outbound.http.headers': required<HttpHeaders>() },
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
