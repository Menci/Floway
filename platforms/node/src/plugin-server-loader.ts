import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { PluginServerLoader, ServerPluginModule } from '@floway-dev/gateway-plugins';
import { PLUGIN_ID_PATTERN, type PluginFactory } from '@floway-dev/gateway-plugins-shared';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const readFileIfExists = async (filePath: string): Promise<string | null> => {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

// Materializes each plugin version at `<cacheRootDir>/<pluginId>/<sha256>/index.mjs`
// so upgrading a plugin writes a new content-addressed path and naturally
// bypasses Node's permanent ESM module cache without query-string hacks.
export const createNodePluginServerLoader = (cacheRootDir: string): PluginServerLoader => {
  const rootDir = resolve(cacheRootDir);

  return {
    runtimeKind: 'node',
    async loadServerModule({ pluginId, sha256, source, hostImport }): Promise<ServerPluginModule> {
      if (!PLUGIN_ID_PATTERN.test(pluginId)) {
        throw new Error(`Invalid plugin id "${pluginId}" for Node plugin server loader`);
      }
      if (!SHA256_HEX_PATTERN.test(sha256)) {
        throw new Error(`Invalid plugin sha256 "${sha256}" for Node plugin server loader`);
      }

      const filePath = resolve(join(rootDir, pluginId, sha256, 'index.mjs'));
      if (!filePath.startsWith(`${rootDir}${sep}`)) {
        throw new Error(`Plugin cache path escapes cache root for "${pluginId}"`);
      }

      const existing = await readFileIfExists(filePath);
      if (existing !== source) {
        const parentDir = dirname(filePath);
        await mkdir(parentDir, { recursive: true });
        const tmpPath = join(parentDir, `.index.${randomBytes(6).toString('hex')}.tmp.mjs`);
        try {
          await writeFile(tmpPath, source, 'utf8');
          await rename(tmpPath, filePath);
        } catch (error) {
          await rm(tmpPath, { force: true }).catch(() => {});
          throw error;
        }
      }

      const fileUrl = pathToFileURL(filePath).href;
      const mod = await import(fileUrl) as { default?: unknown };
      if (typeof mod.default !== 'function') {
        throw new Error(`Plugin "${pluginId}" server entry must export a default factory function`);
      }

      const factory = mod.default as PluginFactory<unknown>;
      const plugin = factory(hostImport);
      if (
        typeof plugin !== 'object'
        || plugin === null
        || typeof (plugin as { setup?: unknown }).setup !== 'function'
      ) {
        throw new Error(`Plugin "${pluginId}" server factory must return an object with a setup(ctx) function`);
      }

      return plugin as ServerPluginModule;
    },
  };
};
