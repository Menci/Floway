import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { nodeWebDistDir } from './static-web.ts';
import { isValidPluginSdkAssetPath } from '@floway-dev/gateway-plugins-shared';
import type { PluginSdkAssetStore } from '@floway-dev/gateway-runtime';

export const nodePluginSdkDistDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.FLOWAY_PLUGIN_SDK_DIR ?? join(nodeWebDistDir(env), 'api', 'plugins', 'sdk');

export const createNodePluginSdkAssetStore = (sdkDir: string): PluginSdkAssetStore => {
  const root = resolve(sdkDir);
  return {
    async readAsset(relPath: string): Promise<Uint8Array | null> {
      if (!isValidPluginSdkAssetPath(relPath)) return null;
      const target = resolve(root, relPath);
      const rel = relative(root, target);
      if (
        rel.length === 0
        || rel === '..'
        || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
        || isAbsolute(rel)
      ) {
        return null;
      }
      try {
        const info = await stat(target);
        if (!info.isFile()) return null;
        const buffer = await readFile(target);
        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return null;
        throw error;
      }
    },
  };
};
