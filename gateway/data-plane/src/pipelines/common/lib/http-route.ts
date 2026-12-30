import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from '../space.ts';
import type { HostErrorRenderer } from './errors.ts';
import type { JsonSpillSchema } from '@floway-dev/json-shared';
import type { CompiledPipeline, Pipeline } from '@floway-dev/pipeline';

export interface GatewayHttpRoute {
  readonly pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
  readonly spillSchema?: JsonSpillSchema;
}

export interface CompiledGatewayHttpRoute {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
  readonly spillSchema?: JsonSpillSchema;
}

export const defineHttpRoute = (
  pipeline: Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  renderHostError: HostErrorRenderer,
  spillSchema?: JsonSpillSchema,
): GatewayHttpRoute => ({
  pipeline,
  renderHostError,
  ...(spillSchema === undefined ? {} : { spillSchema }),
});
