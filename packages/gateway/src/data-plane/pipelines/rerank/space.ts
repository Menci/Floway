import type {
  GatewayCoreBaseRequest,
  GatewayCoreResponse,
  GatewayServices,
} from '../common/index.ts';
import { defineSpace } from '@floway-dev/pipeline';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';
import type { UpstreamOpMap } from '@floway-dev/upstream';

export type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

export type RerankCoreRequest =
  GatewayCoreBaseRequest & UpstreamOpMap['rerank']['request'] & { modelId: string };

export interface RerankCoreResponse extends GatewayCoreResponse<'rerank'> {
  rerankUsage: RerankUsage;
}

export const rerankCoreSpace = defineSpace<
  RerankCoreRequest,
  RerankCoreResponse,
  GatewayServices
>();
