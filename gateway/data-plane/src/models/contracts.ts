import type {
  CatalogUpstreamMeta,
  ModelsCatalogContribution,
  ModelsCatalogEntry,
  PublicModel,
  PublicModelAliasedFrom,
} from '@floway-dev/gateway-contracts';
import type { PluginServerContext } from '@floway-dev/plugin-contracts';
import type { UpstreamModel } from '@floway-dev/upstream-shared';

export type {
  CatalogUpstreamMeta,
  ModelsCatalogContribution,
  ModelsCatalogEntry,
  PublicModel,
  PublicModelAliasedFrom,
  UpstreamModel,
};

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
  entries: readonly ModelsCatalogEntry[],
  ctx: ModelsCatalogRequestContext,
) => readonly ModelsCatalogEntry[] | Promise<readonly ModelsCatalogEntry[]>;

export interface ModelsCatalogFormatter {
  readonly match: (ctx: ModelsCatalogRequestContext) => boolean;
  readonly format: (
    entries: readonly ModelsCatalogEntry[],
    ctx: ModelsCatalogRequestContext,
  ) => Response | Promise<Response>;
}
