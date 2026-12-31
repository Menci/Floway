import type { Context } from 'hono';

import type { webSearchConfigSchema } from '../schemas.ts';
import type { CtxWithJson } from '@floway-dev/gateway-runtime';
import { testWebSearchConfigConnection, loadWebSearchConfig, parseWebSearchConfigStrict, saveWebSearchConfig } from '@floway-dev/gateway-web-search';

export const getWebSearchConfigRoute = async (c: Context) => c.json(await loadWebSearchConfig());

export const putWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const input = c.req.valid('json');
  // A form loaded before the upgrade cannot supply the new credential.
  const deepseek = input.deepseek ?? (await loadWebSearchConfig()).deepseek;
  const config = await saveWebSearchConfig({ ...input, deepseek });
  return c.json(config);
};

export const testWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const result = await testWebSearchConfigConnection(parseWebSearchConfigStrict({ deepseek: { apiKey: '' }, ...c.req.valid('json') }));
  return c.json(result, result.ok ? 200 : 400);
};
