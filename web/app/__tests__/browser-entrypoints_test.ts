import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';

import { build, type Plugin } from 'vite';
import { expect, test } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../../..');
const webRoot = resolve(repoRoot, 'web/app');

const browserPackages = [
  ['agent-setup-config', 'core/agent-setup-config/src/index.ts'],
  ['proxy-config', 'core/proxy-config/src/index.ts'],
  ['protocols-common', 'core/protocols/src/common/index.ts'],
  ['protocols-openai-completions', 'core/protocols/src/openai-completions/index.ts'],
  ['protocols-openai-chat-completions', 'core/protocols/src/openai-chat-completions/index.ts'],
  ['protocols-openai-responses', 'core/protocols/src/openai-responses/index.ts'],
  ['protocols-anthropic-messages', 'core/protocols/src/anthropic-messages/index.ts'],
  ['protocols-gemini-generate-content', 'core/protocols/src/gemini-generate-content/index.ts'],
  ['protocols-rerank', 'core/protocols/src/rerank/index.ts'],
  ['protocols-decision', 'core/protocols/src/decision/index.ts'],
  ['gateway-contracts', 'gateway/contracts/src/index.ts'],
  ['access-control', 'gateway/access-control/src/index.ts'],
  ['upstream-shared', 'upstreams/core/shared/src/index.ts'],
  ['upstream-chatgpt-shared', 'upstreams/chatgpt/shared/src/index.ts'],
  ['upstream-claude-code-shared', 'upstreams/claude-code/shared/src/index.ts'],
  ['upstream-copilot-shared', 'upstreams/copilot/shared/src/index.ts'],
  ['upstream-custom-shared', 'upstreams/custom/shared/src/index.ts'],
  ['upstream-kimi-code-shared', 'upstreams/kimi-code/shared/src/index.ts'],
  ['upstream-ollama-shared', 'upstreams/ollama/shared/src/index.ts'],
  ['upstream-vertex-shared', 'upstreams/vertex/shared/src/index.ts'],
] as const;

const browserGuard = (): Plugin => ({
  name: 'browser-boundary-guard',
  enforce: 'pre',
  resolveId(source) {
    if (isBuiltin(source) || source.startsWith('bun:') || source.startsWith('cloudflare:')) {
      throw new Error(`Backend-only import: ${source}`);
    }
  },
});

test('browser-shared workspace packages exclude backend modules even without tree-shaking', async () => {
  const modules = new Set<string>();
  const entryExports = new Map<string, string[]>();
  await build({
    root: webRoot,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [browserGuard(), {
      name: 'inspect-browser-boundaries',
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue;
          for (const id of Object.keys(chunk.modules)) modules.add(id.replaceAll('\\', '/'));
          if (chunk.isEntry) entryExports.set(chunk.name, chunk.exports);
        }
      },
    }],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: Object.fromEntries(browserPackages.map(([name, rel]) => [name, resolve(repoRoot, rel)])),
        formats: ['es'],
      },
      rolldownOptions: { treeshake: false },
    },
  });

  expect([...entryExports.keys()].sort()).toEqual(browserPackages.map(([name]) => name).sort());
  expect(modules.size).toBeGreaterThan(browserPackages.length);
  expect([...modules].filter(id =>
    /\/core\/(http|pipeline|platform|proxy|agent-setup|translate|test-utils)\//.test(id)
    || /\/upstreams\/[^/]+\/runtime\//.test(id)
    || /\/gateway\/(repo|runtime|dial|catalog|web-search|data-plane|control-plane|scheduled|app|dump)\//.test(id)
    || /\/platforms\/(node|cloudflare)\//.test(id))).toEqual([]);
});

test.each([
  ['node-builtin', 'export { readFileSync } from "node:fs";', /node:fs/],
  ['control-plane-types-only', 'export * from "@floway-dev/gateway-control-plane/app-type";', /"\.\/app-type" is not exported under the conditions/],
] as const)('browser build rejects %s', async (name, source, expected) => {
  const id = `\0${name}`;
  await expect(build({
    root: webRoot,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [browserGuard(), {
      name: 'browser-boundary-probe',
      enforce: 'pre',
      resolveId(specifier) {
        if (specifier === name || specifier.endsWith(`/${name}`)) return id;
      },
      load(moduleId) {
        if (moduleId === id) return source;
      },
    }],
    build: {
      write: false,
      lib: { entry: name, formats: ['es'] },
      rolldownOptions: { treeshake: false },
    },
  })).rejects.toThrow(expected);
});
