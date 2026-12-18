import { randomBytes } from 'node:crypto';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { PluginServerLoader, ServerPluginModule } from '@floway-dev/gateway-plugins';
import { instantiatePluginFactory, PLUGIN_ID_PATTERN } from '@floway-dev/gateway-plugins-shared';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
};

const assertLoaderIdentifiers = (pluginId: string, sha256: string): void => {
  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new Error(`Invalid plugin id "${pluginId}" for Node plugin server loader`);
  }
  if (!SHA256_HEX_PATTERN.test(sha256)) {
    throw new Error(`Invalid plugin sha256 "${sha256}" for Node plugin server loader`);
  }
};

// Materializes each plugin version at `<cacheRootDir>/<pluginId>/<sha256>/index.mjs`
// so upgrading a plugin writes a new content-addressed path and bypasses Node's
// ESM module cache without query-string workarounds.
export const createNodePluginServerLoader = (cacheRootDir: string): PluginServerLoader => {
  const rootDir = resolve(cacheRootDir);

  return {
    async loadServerModule({ pluginId, sha256, source, hostImport }): Promise<ServerPluginModule> {
      assertLoaderIdentifiers(pluginId, sha256);

      const filePath = resolve(join(rootDir, pluginId, sha256, 'index.mjs'));
      if (!(await fileExists(filePath))) {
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

      const mod: unknown = await import(pathToFileURL(filePath).href);
      return instantiatePluginFactory('server', pluginId, mod, hostImport);
    },

    async evictServerModule(pluginId: string, sha256: string): Promise<void> {
      assertLoaderIdentifiers(pluginId, sha256);
      const versionDir = resolve(join(rootDir, pluginId, sha256));
      await rm(versionDir, { recursive: true, force: true });
    },
  };
};
