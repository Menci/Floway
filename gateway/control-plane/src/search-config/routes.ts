import type { Context } from 'hono';

import type { webSearchConfigSchema } from '../schemas.ts';
import type { CtxWithJson } from '@floway-dev/gateway-runtime';
import { testWebSearchConfigConnection, loadWebSearchConfig, saveWebSearchConfig } from '@floway-dev/gateway-web-search';

export const getWebSearchConfigRoute = async (c: Context) => c.json(await loadWebSearchConfig());

export const putWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) =>
  c.json(await saveWebSearchConfig(c.req.valid('json')));

export const testWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const result = await testWebSearchConfigConnection(c.req.valid('json'));
  return c.json(result, result.ok ? 200 : 400);
};
