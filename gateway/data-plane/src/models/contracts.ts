import type { PublicModel, PublicModelAliasedFrom, PublicModelsResponse } from '@floway-dev/gateway-contracts';

export type { PublicModel, PublicModelAliasedFrom, PublicModelsResponse };

export interface ModelsCatalogUser {
  readonly id: number;
  readonly username: string;
  readonly email: string | null;
  readonly isAdmin: boolean;
}

export interface ModelsCatalogApiKey {
  readonly id: string;
  readonly name: string;
  readonly upstreamIds: readonly string[] | null;
}

export interface ModelsCatalogRequestContext {
  readonly user: ModelsCatalogUser;
  readonly apiKey: ModelsCatalogApiKey;
  readonly headers: Headers;
  readonly url: URL;
}

export type ModelsCatalogFilter = (
  models: readonly Readonly<PublicModel>[],
  ctx: ModelsCatalogRequestContext,
) => readonly PublicModel[] | Promise<readonly PublicModel[]>;

export interface ModelsCatalogFormatter {
  readonly match: (ctx: ModelsCatalogRequestContext) => boolean;
  readonly format: (
    catalog: PublicModelsResponse,
    ctx: ModelsCatalogRequestContext,
  ) => Response | Promise<Response>;
}
