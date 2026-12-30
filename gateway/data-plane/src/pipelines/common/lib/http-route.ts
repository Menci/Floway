import type { RoutePluginAnchors } from '../../plugins/contracts.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../space.ts';
import type { HostErrorRenderer } from './errors.ts';
import type { CompiledPipeline, Pipeline } from '@floway-dev/pipeline';

type HttpRoutePipelineBuilder = (
  anchors: RoutePluginAnchors,
) => Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;

export interface GatewayHttpRoute {
  readonly buildPipeline: HttpRoutePipelineBuilder;
  readonly renderHostError: HostErrorRenderer;
}

export interface CompiledGatewayHttpRoute {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
}

export const defineHttpRoute = (
  buildPipeline: HttpRoutePipelineBuilder,
  renderHostError: HostErrorRenderer,
): GatewayHttpRoute => ({
  buildPipeline,
  renderHostError,
});
