import { Hono, type Context, type ExecutionContext } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { internalErrorResponse } from '@floway-dev/gateway-runtime';

export const controlPlaneOnError = (error: Error, c: Context) =>
  error instanceof HTTPException
    ? c.json({ error: error.message }, error.status)
    : internalErrorResponse(error, c);

interface WrapDynamicSubAppOptions {
  readonly mountPath: string;
  readonly getPath?: (request: Request) => string;
}

export type DynamicSubAppDispatcher<TVars extends object> = (
  c: Context,
  vars: TVars,
  request?: Request,
) => Promise<Response>;

const forwardedVars = new WeakMap<Request, Readonly<Record<string, unknown>>>();

export const wrapDynamicSubApp = <TVars extends object>(
  inner: Hono<any, any, any>,
  options: WrapDynamicSubAppOptions,
): DynamicSubAppDispatcher<TVars> => {
  const subApp = new Hono<{ Variables: Record<string, unknown> }>(
    options.getPath !== undefined ? { getPath: options.getPath } : undefined,
  )
    .onError(controlPlaneOnError)
    .use('*', async (subC, next) => {
      const vars = forwardedVars.get(subC.req.raw);
      if (vars === undefined) {
        throw new Error('Missing forwarded variables for dynamic sub-app request');
      }
      for (const [key, value] of Object.entries(vars)) {
        subC.set(key, value);
      }
      await next();
    })
    .route(options.mountPath, inner as Hono<{ Variables: Record<string, unknown> }>);

  return async (c, vars, request = c.req.raw) => {
    let executionCtx: ExecutionContext | undefined;
    try {
      executionCtx = c.executionCtx;
    } catch {
      executionCtx = undefined;
    }

    forwardedVars.set(request, vars as Readonly<Record<string, unknown>>);

    try {
      return await subApp.fetch(request, undefined, executionCtx);
    } finally {
      forwardedVars.delete(request);
    }
  };
};
