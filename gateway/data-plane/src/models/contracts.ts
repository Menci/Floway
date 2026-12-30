import type { PublicModel, PublicModelAliasedFrom } from '@floway-dev/gateway-contracts';
import type { PluginServerContext } from '@floway-dev/plugin-contracts';

export type { PublicModel, PublicModelAliasedFrom };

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

export interface ModelsCatalogRequestContext extends PluginServerContext {
  readonly user: ModelsCatalogUser;
  readonly apiKey: ModelsCatalogApiKey;
  readonly headers: Headers;
  readonly url: URL;
  readonly signal: AbortSignal;
}

export type ModelsCatalogTransform = (
  models: readonly Readonly<PublicModel>[],
  ctx: ModelsCatalogRequestContext,
) => readonly PublicModel[] | Promise<readonly PublicModel[]>;

export interface ModelsCatalogFormatter {
  readonly match: (ctx: ModelsCatalogRequestContext) => boolean;
  readonly format: (
    models: readonly Readonly<PublicModel>[],
    ctx: ModelsCatalogRequestContext,
  ) => Response | Promise<Response>;
}
