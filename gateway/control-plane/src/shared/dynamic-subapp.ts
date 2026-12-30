import { Hono, type Context, type ExecutionContext } from 'hono';
import { HTTPException } from 'hono/http-exception';

import {
  internalErrorResponse,
  type AuthedContext,
  type AuthVars,
} from '@floway-dev/gateway-runtime';

export const controlPlaneOnError = (error: Error, c: Context) =>
  error instanceof HTTPException
    ? c.json({ error: error.message }, error.status)
    : internalErrorResponse(error, c);

interface WrapDynamicSubAppOptions {
  readonly mountPath: string;
  readonly getPath?: (request: Request) => string;
}

const forwardedAuthVars = new WeakMap<Request, AuthVars>();

export const wrapDynamicSubApp = (
  inner: Hono<any, any, any>,
  options: WrapDynamicSubAppOptions,
): Hono<{ Variables: AuthVars }> =>
  new Hono<{ Variables: AuthVars }>(
    options.getPath !== undefined ? { getPath: options.getPath } : undefined,
  )
    .onError(controlPlaneOnError)
    .use('*', async (subC, next) => {
      const vars = forwardedAuthVars.get(subC.req.raw);
      if (vars === undefined) {
        throw new Error('Missing forwarded AuthVars for dynamic sub-app request');
      }
      subC.set('apiKey', vars.apiKey);
      subC.set('user', vars.user);
      subC.set('sessionId', vars.sessionId);
      subC.set('authMethod', vars.authMethod);
      subC.set('clientSettings', vars.clientSettings);
      await next();
    })
    .route(options.mountPath, inner as Hono<{ Variables: AuthVars }>);

export const dispatchDynamicSubApp = async (
  c: AuthedContext,
  subApp: Hono<{ Variables: AuthVars }>,
): Promise<Response> => {
  let executionCtx: ExecutionContext | undefined;
  try {
    executionCtx = c.executionCtx;
  } catch {
    executionCtx = undefined;
  }

  forwardedAuthVars.set(c.req.raw, {
    apiKey: c.get('apiKey'),
    user: c.get('user'),
    sessionId: c.get('sessionId'),
    authMethod: c.get('authMethod'),
    clientSettings: c.get('clientSettings'),
  });

  try {
    return await subApp.fetch(c.req.raw, c.env, executionCtx);
  } finally {
    forwardedAuthVars.delete(c.req.raw);
  }
};
