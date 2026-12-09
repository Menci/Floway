import type {
  GatewayCoreOpRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../common/index.ts';
import { defineSpace } from '@floway-dev/pipeline';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

export interface RerankCoreResponse extends GatewayCoreOpResponse<'rerank'> {
  rerankUsage: RerankUsage;
}

export const rerankCoreSpace = defineSpace<
  GatewayCoreOpRequest<'rerank'>,
  RerankCoreResponse,
  GatewayServices
>();
