import type { PublicModel, PublicModelsResponse } from '@floway-dev/gateway-contracts';
import type { ApiKey, User } from '@floway-dev/gateway-repo';

export type { PublicModel, PublicModelsResponse };

export interface ModelsCatalogRequestContext {
  readonly user: User;
  readonly apiKey: ApiKey;
  readonly headers: Headers;
  readonly url: URL;
}

export type ModelsCatalogFilter = (
  models: readonly PublicModel[],
  ctx: ModelsCatalogRequestContext,
) => readonly PublicModel[] | Promise<readonly PublicModel[]>;

export interface ModelsCatalogFormatter {
  readonly match: (ctx: ModelsCatalogRequestContext) => boolean;
  readonly format: (
    catalog: PublicModelsResponse,
    ctx: ModelsCatalogRequestContext,
  ) => Response | Promise<Response>;
}
