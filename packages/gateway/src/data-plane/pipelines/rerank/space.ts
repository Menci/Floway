import type { RerankUsage } from './lib/usage.ts';
import type { GatewayServices } from '../common/index.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';

export interface RerankPrivateResponse {
  'rerank.usage': RerankUsage;
}

export const rerankSpace: Space<Record<never, never>, RerankPrivateResponse, GatewayServices> =
  defineSpace<Record<never, never>, RerankPrivateResponse, GatewayServices>();
