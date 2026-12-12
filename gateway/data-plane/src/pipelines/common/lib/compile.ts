import type { HostErrorRenderer } from './errors.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../space.ts';
import { compile, type CompiledPipeline, type Pipeline } from '@floway-dev/pipeline';

export interface GatewayHttpRoute {
  readonly pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
}

export interface CompiledGatewayHttpRoute {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
}

export const defineHttpRoute = (
  pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  renderHostError: HostErrorRenderer,
): GatewayHttpRoute => ({
  pipeline,
  renderHostError,
});

export const compileHttpRoute = (route: GatewayHttpRoute): CompiledGatewayHttpRoute => ({
  entry: compile(route.pipeline),
  renderHostError: route.renderHostError,
});
