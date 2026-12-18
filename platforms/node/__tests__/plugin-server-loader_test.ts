import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { createNodePluginServerLoader } from '../src/plugin-server-loader.ts';
import { createHostImport, type PluginBaseContext } from '@floway-dev/gateway-plugins-shared';

interface TestPluginContext extends PluginBaseContext {
  readonly registerUpstream: (registration: unknown) => void;
}

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'floway-node-plugin-loader-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('createNodePluginServerLoader', () => {
  test('materializes and imports a factory ESM module, bypasses ESM cache on sha256 upgrade, and evicts old materialized directories', async () => {
    const cacheDir = await makeTempDir();
    const loader = createNodePluginServerLoader(cacheDir);
    const hostImport = createHostImport({
      '@floway-dev/upstream': Object.freeze({ tag: 'host-token' }),
    });

    const shaV1 = 'a'.repeat(64);
    const sourceV1 = `
export default (__flowayImport) => {
  const { tag } = __flowayImport('@floway-dev/upstream');
  return {
    setup(ctx) {
      ctx.registerUpstream({ kind: 'v1-' + tag });
    },
  };
};
`;

    const modV1 = await loader.loadServerModule({
      pluginId: 'acme-node',
      sha256: shaV1,
      source: sourceV1,
      hostImport,
    });

    const registeredV1: unknown[] = [];
    const ctxV1: TestPluginContext = {
      pluginId: 'acme-node',
      registerUpstream: reg => { registeredV1.push(reg); },
    };
    await modV1.setup(ctxV1);
    expect(registeredV1).toEqual([{ kind: 'v1-host-token' }]);

    const cachedFile = join(cacheDir, 'acme-node', shaV1, 'index.mjs');
    const statBefore = await stat(cachedFile);

    await loader.loadServerModule({
      pluginId: 'acme-node',
      sha256: shaV1,
      source: sourceV1,
      hostImport,
    });
    const statAfter = await stat(cachedFile);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);

    const shaV2 = 'b'.repeat(64);
    const sourceV2 = `
export default (__flowayImport) => {
  const { tag } = __flowayImport('@floway-dev/upstream');
  return {
    setup(ctx) {
      ctx.registerUpstream({ kind: 'v2-' + tag });
    },
  };
};
`;

    const modV2 = await loader.loadServerModule({
      pluginId: 'acme-node',
      sha256: shaV2,
      source: sourceV2,
      hostImport,
    });

    const registeredV2: unknown[] = [];
    const ctxV2: TestPluginContext = {
      pluginId: 'acme-node',
      registerUpstream: reg => { registeredV2.push(reg); },
    };
    await modV2.setup(ctxV2);
    expect(registeredV2).toEqual([{ kind: 'v2-host-token' }]);

    await loader.evictServerModule?.('acme-node', shaV1);
    await expect(stat(cachedFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(cacheDir, 'acme-node', shaV2, 'index.mjs'))).resolves.toBeDefined();
  });

  test('rejects invalid plugin contracts and path traversal inputs', async () => {
    const cacheDir = await makeTempDir();
    const loader = createNodePluginServerLoader(cacheDir);
    const hostImport = createHostImport({});

    await expect(loader.loadServerModule({
      pluginId: '../escape',
      sha256: 'c'.repeat(64),
      source: 'export default () => ({ setup() {} });',
      hostImport,
    })).rejects.toThrow('Invalid plugin id');

    await expect(loader.loadServerModule({
      pluginId: 'acme-node',
      sha256: 'not-a-sha',
      source: 'export default () => ({ setup() {} });',
      hostImport,
    })).rejects.toThrow('Invalid plugin sha256');

    await expect(loader.loadServerModule({
      pluginId: 'acme-node',
      sha256: 'd'.repeat(64),
      source: 'export const notDefault = 42;',
      hostImport,
    })).rejects.toThrow('default-export a factory function');

    await expect(loader.loadServerModule({
      pluginId: 'acme-node',
      sha256: 'e'.repeat(64),
      source: 'export default () => ({ noSetup: true });',
      hostImport,
    })).rejects.toThrow('setup(ctx) function');
  });
});
