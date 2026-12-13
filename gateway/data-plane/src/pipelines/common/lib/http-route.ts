import type { HostErrorRenderer } from './errors.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../space.ts';
import type { CompiledPipeline, Pipeline } from '@floway-dev/pipeline';

export interface InboundJsonSpillOptions {
  readonly allowedRootKeys?: ReadonlySet<string>;
}

export interface GatewayHttpRoute {
  readonly pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
  readonly inboundJsonSpill?: InboundJsonSpillOptions;
}

export interface CompiledGatewayHttpRoute {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
  readonly inboundJsonSpill?: InboundJsonSpillOptions;
}

export const defineHttpRoute = (
  pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  renderHostError: HostErrorRenderer,
  options?: {
    readonly inboundJsonSpill?: InboundJsonSpillOptions;
  },
): GatewayHttpRoute => ({
  pipeline,
  renderHostError,
  ...(options?.inboundJsonSpill !== undefined ? { inboundJsonSpill: options.inboundJsonSpill } : {}),
});
