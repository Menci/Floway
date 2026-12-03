import type { ModelEndpointKey, ModelEndpoints } from '@floway-dev/protocols/common';

// Merge N endpoint maps. For each repeated key, shallow-spread the prior and
// incoming sub-capabilities, so colliding fields are last-wins. Used at two
// layers — the catalog merge collapses multiple upstream surfaces of the same
// public id into one row, and the alias listing advertises the merged endpoints
// across an alias's available targets.
export const unionEndpoints = (endpointsList: readonly ModelEndpoints[]): ModelEndpoints => {
  const result: ModelEndpoints = {};
  for (const endpoints of endpointsList) {
    for (const key of Object.keys(endpoints) as ModelEndpointKey[]) {
      const incoming = endpoints[key];
      if (incoming === undefined) continue;
      result[key] = { ...result[key], ...incoming };
    }
  }
  return result;
};
