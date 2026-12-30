import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { internalErrorResponse } from '@floway-dev/gateway-runtime';

export const controlPlaneOnError = (error: Error, c: Context) =>
  error instanceof HTTPException
    ? c.json({ error: error.message }, error.status)
    : internalErrorResponse(error, c);
