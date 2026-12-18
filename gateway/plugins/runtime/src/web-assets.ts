import {
  collectDeclaredWebAssetPaths,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginWebAsset {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export const DEFAULT_MAX_CACHED_WEB_ASSET_PLUGINS = 64;

export const contentTypeForAssetPath = (assetPath: string): string => {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  return 'application/octet-stream';
};

export const declaredWebAssetPaths = (manifest: PluginManifest): ReadonlySet<string> => {
  const paths = new Set(collectDeclaredWebAssetPaths(manifest));
  if (manifest.server !== undefined) paths.delete(manifest.server.entry);
  return paths;
};

interface CachedPluginAssets {
  readonly pluginId: string;
  readonly sha256: string;
  readonly assets: ReadonlyMap<string, Uint8Array>;
}

const cacheKeyFor = (pluginId: string, sha256: string): string => `${pluginId}:${sha256}`;

// Bounded LRU cache of extracted web assets keyed strictly by archive-relative paths.
export class PluginWebAssetCache {
  private readonly cache = new Map<string, CachedPluginAssets>();
  private readonly maxCachedPlugins: number;

  constructor(maxCachedPlugins = DEFAULT_MAX_CACHED_WEB_ASSET_PLUGINS) {
    this.maxCachedPlugins = maxCachedPlugins;
  }

  get size(): number {
    return this.cache.size;
  }

  get(pluginId: string, sha256: string, assetPath: string): PluginWebAsset | null {
    const key = cacheKeyFor(pluginId, sha256);
    const entry = this.cache.get(key);
    if (entry === undefined) return null;

    // Refresh insertion order so active entries stay hot under LRU eviction.
    this.cache.delete(key);
    this.cache.set(key, entry);

    const bytes = entry.assets.get(assetPath);
    if (bytes === undefined) return null;
    return {
      bytes,
      contentType: contentTypeForAssetPath(assetPath),
    };
  }

  has(pluginId: string, sha256: string): boolean {
    return this.cache.has(cacheKeyFor(pluginId, sha256));
  }

  populate(
    pluginId: string,
    sha256: string,
    manifest: PluginManifest,
    entries: ReadonlyMap<string, Uint8Array>,
  ): ReadonlyMap<string, Uint8Array> {
    const allowed = declaredWebAssetPaths(manifest);
    const assets = new Map<string, Uint8Array>();
    for (const path of allowed) {
      const entry = entries.get(path);
      if (entry === undefined) {
        throw new Error(`Plugin "${pluginId}" archive is missing declared web asset "${path}"`);
      }
      assets.set(path, entry);
    }

    if (assets.size > 0 && this.maxCachedPlugins > 0) {
      const key = cacheKeyFor(pluginId, sha256);
      this.cache.delete(key);
      while (this.cache.size >= this.maxCachedPlugins) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.cache.delete(oldestKey);
      }
      this.cache.set(key, { pluginId, sha256, assets });
    }

    return assets;
  }

  delete(pluginId: string, sha256: string): void {
    this.cache.delete(cacheKeyFor(pluginId, sha256));
  }

  evictPlugin(pluginId: string): void {
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.pluginId === pluginId) {
        this.cache.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }
}
