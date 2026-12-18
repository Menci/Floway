import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { cleanup, screen } from '@testing-library/react';
import { strFromU8, unzipSync } from 'fflate';
import { FormProvider, useForm } from 'react-hook-form';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UpstreamRecord } from '../../src/api/types';
import { UpstreamKindConfigSection } from '../../src/components/upstream-editor/upstream-kind-config';
import { i18n, setLanguage } from '../../src/i18n';
import { getWebPluginClientState } from '../../src/plugins/client-state';
import {
  resetWebPluginsForTesting,
  setWebPluginEvaluatorForTesting,
  syncWebPlugins,
} from '../../src/plugins/loader';
import { upstreamWebRegistry } from '../../src/upstreams';
import { upstreamRecord } from '../api/upstream-fixture';
import {
  parsePluginManifest,
  type PluginManifest,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { renderInApp } from '@floway-dev/web-winui/testing';

const REPO_ROOT = resolve(process.cwd());
const TSX_BIN = join(REPO_ROOT, 'tools/plugin-sdk/node_modules/.bin/tsx');
const PLUGIN_SDK_CLI = join(REPO_ROOT, 'tools/plugin-sdk/src/cli.ts');

interface LoadedBuiltArchive {
  readonly vendor: string;
  readonly manifest: PluginManifest;
  readonly archiveBytes: Uint8Array;
}

const evaluateEsmDataUrl = async (source: string): Promise<Record<string, unknown>> => {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return (await import(/* @vite-ignore */ `data:text/javascript;base64,${encoded}`)) as Record<string, unknown>;
};

const serveBuiltArchives = (builtArchives: readonly LoadedBuiltArchive[]): void => {
  const plugins: PluginWebRuntimeEntry[] = [];
  const assetBodies = new Map<string, { body: string; contentType: string }>();

  for (const built of builtArchives) {
    const sha256 = createHash('sha256').update(built.archiveBytes).digest('hex');
    const unzipped = unzipSync(built.archiveBytes);
    const baseUrl = `/api/plugins/${encodeURIComponent(built.manifest.id)}/${sha256}`;
    const web = built.manifest.web;
    if (!web) continue;

    const entryUrl = `${baseUrl}/${web.entry}`;
    assetBodies.set(entryUrl, {
      body: strFromU8(unzipped[web.entry]!),
      contentType: 'text/javascript; charset=utf-8',
    });

    const styleUrls: string[] = [];
    for (const stylePath of web.styles ?? []) {
      const url = `${baseUrl}/${stylePath}`;
      styleUrls.push(url);
      assetBodies.set(url, {
        body: strFromU8(unzipped[stylePath]!),
        contentType: 'text/css; charset=utf-8',
      });
    }

    const localeUrls: Record<string, string> = {};
    for (const [lang, localePath] of Object.entries(web.locales ?? {})) {
      const url = `${baseUrl}/${localePath}`;
      localeUrls[lang] = url;
      assetBodies.set(url, {
        body: strFromU8(unzipped[localePath]!),
        contentType: 'application/json; charset=utf-8',
      });
    }

    plugins.push({
      id: built.manifest.id,
      name: built.manifest.name,
      version: built.manifest.version,
      sha256,
      status: 'compatible',
      contributions: built.manifest.contributions,
      entryUrl,
      styleUrls,
      localeUrls,
      diagnostics: [],
    });
  }

  const runtimeResponse: PluginWebRuntimeResponse = { plugins };

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input), 'http://localhost').pathname;
    if (pathname === '/api/plugins/web-runtime') {
      return Response.json(runtimeResponse);
    }
    const asset = assetBodies.get(pathname);
    if (asset !== undefined) {
      return new Response(asset.body, { headers: { 'content-type': asset.contentType } });
    }
    throw new Error(`Unexpected web plugin fetch: ${pathname}`);
  }));
};

function ConfigFormHarness({ record }: { readonly record: UpstreamRecord }) {
  const registration = upstreamWebRegistry.get(record.kind);
  const form = useForm({
    defaultValues: {
      name: record.name,
      enabled: record.enabled,
      usage_refresh_interval_minutes: record.usage_refresh_interval_minutes,
      proxy_fallback_list: record.proxy_fallback_list,
      disabled_public_model_ids: record.disabled_public_model_ids,
      model_prefix: record.model_prefix,
      option_overrides: record.option_overrides,
      manual_models: 'manual_models' in record ? record.manual_models : [],
      config: registration.prepareFormConfig(record),
      state: record.state,
    },
  });

  return (
    <FormProvider {...form}>
      <UpstreamKindConfigSection onPatch={() => {}} record={record} />
    </FormProvider>
  );
}

let tempDir = '';
let allBuiltArchives: LoadedBuiltArchive[] = [];

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'floway-web-builtin-e2e-'));
  execFileSync(TSX_BIN, [PLUGIN_SDK_CLI, 'build', '--builtin', 'all', '--out', tempDir], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });

  const archiveFiles = readdirSync(tempDir)
    .filter(file => file.endsWith('.flwplg'))
    .sort();

  allBuiltArchives = archiveFiles.map(file => {
    const archiveBytes = new Uint8Array(readFileSync(join(tempDir, file)));
    const unzipped = unzipSync(archiveBytes);
    const manifest = parsePluginManifest(JSON.parse(strFromU8(unzipped['manifest.json']!)));
    const vendor = manifest.contributions.upstreams?.[0]?.kind;
    if (!vendor) {
      throw new Error(`Built archive ${file} declared no upstream contribution.`);
    }
    return { vendor, manifest, archiveBytes };
  });
}, 30_000);

afterAll(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  resetWebPluginsForTesting();
  setWebPluginEvaluatorForTesting(evaluateEsmDataUrl);
});

afterEach(async () => {
  cleanup();
  resetWebPluginsForTesting();
  vi.unstubAllGlobals();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
});

describe('Built-in .flwplg web bundles end-to-end', () => {
  it('loads all 8 built-in .flwplg web bundles via syncWebPlugins with real HOST_WEB_MODULES and reverts cleanly on unload', async () => {
    expect(allBuiltArchives).toHaveLength(8);
    serveBuiltArchives(allBuiltArchives);
    await syncWebPlugins();

    const clientState = getWebPluginClientState();
    for (const built of allBuiltArchives) {
      const { vendor, manifest } = built;
      expect(upstreamWebRegistry.getPluginOwner(vendor), vendor).toBe(manifest.id);
      expect(clientState.plugins[manifest.id]?.status, vendor).toBe('loaded');
      expect(clientState.plugins[manifest.id]?.diagnostics, vendor).toEqual([]);
      expect(
        document.head.querySelectorAll(`style[data-floway-plugin="${manifest.id}"]`).length,
        vendor,
      ).toBeGreaterThan(0);
    }

    // Unloading all plugins cleanly restores every built-in registration.
    serveBuiltArchives([]);
    await syncWebPlugins();

    for (const { vendor, manifest } of allBuiltArchives) {
      expect(upstreamWebRegistry.getPluginOwner(vendor), vendor).toBeNull();
      expect(upstreamWebRegistry.has(vendor), vendor).toBe(true);
      expect(
        document.head.querySelectorAll(`style[data-floway-plugin="${manifest.id}"]`),
        vendor,
      ).toHaveLength(0);
    }
  });

  it('renders real bundled copilot.flwplg and custom.flwplg ConfigSection components and updates locale on language change', async () => {
    const copilotBuilt = allBuiltArchives.find(item => item.vendor === 'copilot')!;
    const customBuilt = allBuiltArchives.find(item => item.vendor === 'custom')!;

    serveBuiltArchives([copilotBuilt, customBuilt]);
    await syncWebPlugins();

    expect(upstreamWebRegistry.getPluginOwner('copilot')).toBe('floway.builtin.copilot');
    expect(upstreamWebRegistry.getPluginOwner('custom')).toBe('floway.builtin.custom');

    const copilotRecord = upstreamRecord('up_copilot_plugin', {
      kind: 'copilot',
      config: { githubHost: 'github.com', user: { id: 0, login: '', name: null, avatar_url: '' } },
      state: null,
    });
    const customRecord = upstreamRecord('up_custom_plugin', {
      kind: 'custom',
      config: {
        baseUrl: 'https://custom-plugin.example.com/v1',
        apiKey: '',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: true, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
      },
      manual_models: [],
      state: null,
    });

    const { unmount } = renderInApp(
      <div>
        <ConfigFormHarness record={copilotRecord} />
        <ConfigFormHarness record={customRecord} />
      </div>,
    );

    expect(screen.queryByText('Plugin UI failed to render')).toBeNull();
    expect(screen.getByText('GitHub host')).toBeTruthy();
    expect(screen.getByText('Connect GitHub')).toBeTruthy();
    expect(screen.getByDisplayValue('https://custom-plugin.example.com/v1')).toBeTruthy();
    expect(getWebPluginClientState().plugins['floway.builtin.copilot']?.diagnostics).toEqual([]);
    expect(getWebPluginClientState().plugins['floway.builtin.custom']?.diagnostics).toEqual([]);

    // Switching language lazily fetches `web/locales/zh-Hans.json` from the real archives.
    await setLanguage('zh-Hans');
    expect(await screen.findByText('连接 GitHub')).toBeTruthy();

    unmount();
  });
});
