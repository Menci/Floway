import type {
  GatewayCoreOpRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../common/index.ts';
import { defineSpace } from '@floway-dev/pipeline';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export interface RerankUsage extends Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'> {
  readonly usageModelKey?: string;
}

export interface RerankCoreResponse extends GatewayCoreOpResponse<'rerank'> {
  rerankUsage: RerankUsage;
}

export const rerankCoreSpace = defineSpace<
  GatewayCoreOpRequest<'rerank'>,
  RerankCoreResponse,
  GatewayServices
>();
