import type { Context } from 'hono';

import { testWebSearchConfigConnection } from '../../data-plane/pipelines/search/local-web-search/lib/backend.ts';
import { loadWebSearchConfig, parseWebSearchConfigStrict, saveWebSearchConfig } from '../../data-plane/pipelines/search/local-web-search/lib/config.ts';
import { type CtxWithJson } from '../../middleware/zod-validator.ts';
import { getRepo } from '../../repo/index.ts';
import type { webSearchConfigSchema } from '../schemas.ts';

export const getWebSearchConfigRoute = async (c: Context) => c.json(await loadWebSearchConfig(getRepo()));

export const putWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const config = await saveWebSearchConfig(c.req.valid('json'), getRepo());
  return c.json(config);
};

export const testWebSearchConfigRoute = async (c: CtxWithJson<typeof webSearchConfigSchema>) => {
  const result = await testWebSearchConfigConnection(parseWebSearchConfigStrict(c.req.valid('json')));
  return c.json(result, result.ok ? 200 : 400);
};
