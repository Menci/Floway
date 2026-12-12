import type { Context } from 'hono';

import type { webSearchConfigSchema } from '../schemas.ts';
import { testWebSearchConfigConnection, loadWebSearchConfig, parseWebSearchConfigStrict, saveWebSearchConfig } from '@floway-dev/gateway-web-search';
import type { CtxWithJson } from '@floway-dev/upstream-control-plane';

export const getWebSearchConfigRoute = async (c: Context) => c.json(await loadWebSearchConfig());

export const putWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const config = await saveWebSearchConfig(c.req.valid('json'));
  return c.json(config);
};

export const testWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const result = await testWebSearchConfigConnection(parseWebSearchConfigStrict(c.req.valid('json')));
  return c.json(result, result.ok ? 200 : 400);
};
