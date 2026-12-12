import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../space.ts';
import { compile, type CompiledPipeline, type Pipeline } from '@floway-dev/pipeline';

export interface GatewayHttpRoute {
  readonly pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => InboundHttpResponse;
}

export interface CompiledGatewayHttpRoute {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => InboundHttpResponse;
}

export const defineHttpRoute = (
  pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  panicResponse: (error: unknown) => InboundHttpResponse,
): GatewayHttpRoute => ({
  pipeline,
  panicResponse,
});

export const compileHttpRoute = (route: GatewayHttpRoute): CompiledGatewayHttpRoute => ({
  entry: compile(route.pipeline),
  panicResponse: route.panicResponse,
});
