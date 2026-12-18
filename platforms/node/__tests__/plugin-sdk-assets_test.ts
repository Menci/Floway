import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { createNodePluginSdkAssetStore, nodePluginSdkDistDir } from '../src/plugin-sdk-assets.ts';

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'floway-node-sdk-assets-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createNodePluginSdkAssetStore', () => {
  test('reads meta.json, skill.md, and tarballs, returns null for directories, and blocks unsafe paths', async () => {
    const root = makeTempDir();
    const sdkDir = join(root, 'sdk');
    mkdirSync(join(sdkDir, 'tarballs'), { recursive: true });
    writeFileSync(join(root, 'outside.txt'), 'secret');
    writeFileSync(join(sdkDir, 'meta.json'), '{"version":"0.0.0-abc"}');
    writeFileSync(join(sdkDir, 'skill.md'), '# Skill');
    writeFileSync(join(sdkDir, 'tarballs/floway-plugin-sdk-12345678-deadbeef.tgz'), new Uint8Array([0x1f, 0x8b]));
    writeFileSync(join(sdkDir, 'tarballs/foo..bar.tgz'), new Uint8Array([0x01, 0x02]));

    const store = createNodePluginSdkAssetStore(sdkDir);

    const meta = await store.readAsset('meta.json');
    expect(new TextDecoder().decode(meta!)).toBe('{"version":"0.0.0-abc"}');

    const skill = await store.readAsset('skill.md');
    expect(new TextDecoder().decode(skill!)).toBe('# Skill');

    const tarball = await store.readAsset('tarballs/floway-plugin-sdk-12345678-deadbeef.tgz');
    expect(tarball).toEqual(new Uint8Array([0x1f, 0x8b]));

    const dotted = await store.readAsset('tarballs/foo..bar.tgz');
    expect(dotted).toEqual(new Uint8Array([0x01, 0x02]));

    // Directory paths and non-directory traversals return null without throwing EISDIR/ENOTDIR.
    expect(await store.readAsset('tarballs')).toBeNull();
    expect(await store.readAsset('meta.json/child')).toBeNull();

    expect(await store.readAsset('missing.json')).toBeNull();
    expect(await store.readAsset('')).toBeNull();
    expect(await store.readAsset('/skill.md')).toBeNull();
    expect(await store.readAsset('../outside.txt')).toBeNull();
    expect(await store.readAsset('%2e%2e/outside.txt')).toBeNull();
    expect(await store.readAsset('tarballs\\bad.tgz')).toBeNull();
    expect(await store.readAsset('meta.json?v=1')).toBeNull();
    expect(await store.readAsset('meta.json#frag')).toBeNull();
    expect(await store.readAsset('meta.json\0.txt')).toBeNull();
  });

  test('resolves FLOWAY_PLUGIN_SDK_DIR override or falls back to <webDist>/api/plugins/sdk', () => {
    expect(nodePluginSdkDistDir({ FLOWAY_PLUGIN_SDK_DIR: '/custom/sdk' })).toBe('/custom/sdk');
    expect(nodePluginSdkDistDir({ FLOWAY_WEB_DIST_DIR: '/srv/web' })).toBe('/srv/web/api/plugins/sdk');
  });
});
