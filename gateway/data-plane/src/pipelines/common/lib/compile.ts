import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../space.ts';
import { compile, type CompiledPipeline, type Pipeline } from '@floway-dev/pipeline';
import { upstreamRegistry } from '@floway-dev/upstream';

const compiledCache = new WeakMap<
  Pipeline<any, any, any>,
  { readonly version: number; readonly compiled: CompiledPipeline<any, any, any> }
>();

// Compiles a gateway pipeline against the current `upstreamRegistry` snapshot
// and caches the result until the registry version changes, keeping module
// evaluation order independent of upstream registration while letting
// `mountDataPlane` validate every route eagerly at startup.
export const compileGatewayPipeline = <Req, Res, S>(
  pipeline: Pipeline<Req, Res, S>,
): CompiledPipeline<Req, Res, S> => {
  const version = upstreamRegistry.version;
  const cached = compiledCache.get(pipeline);
  if (cached?.version === version) {
    return cached.compiled as CompiledPipeline<Req, Res, S>;
  }
  const compiled = compile(pipeline);
  compiledCache.set(pipeline, { version, compiled });
  return compiled;
};

export interface GatewayHttpRouteEntry {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => InboundHttpResponse;
}

export const defineHttpRouteEntry = (
  pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  panicResponse: (error: unknown) => InboundHttpResponse,
): GatewayHttpRouteEntry => ({
  get entry() {
    return compileGatewayPipeline(pipeline);
  },
  panicResponse,
});
