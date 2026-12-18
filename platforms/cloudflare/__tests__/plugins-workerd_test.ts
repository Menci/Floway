import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parse } from 'jsonc-parser';
import { describe, expect, test } from 'vitest';

import {
  BUILTIN_UPSTREAM_VENDORS,
  buildPluginArchive,
  initPluginProject,
} from '@floway-dev/plugin-sdk';

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));

describe('Cloudflare Workers sval plugin runtime (real workerd)', () => {
  test('bundles platforms/cloudflare/entry.ts cleanly for workerd without native bindings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'floway-cf-entry-bundle-'));
    try {
      const outFile = join(directory, 'entry.mjs');
      await execute(wranglerRequire.resolve('esbuild/bin/esbuild'), [
        fileURLToPath(new URL('../entry.ts', import.meta.url)),
        '--bundle',
        '--format=esm',
        '--platform=node',
        '--conditions=workerd,worker,import',
        '--external:cloudflare:*',
        '--external:node:*',
        '--external:crypto',
        `--outfile=${outFile}`,
      ]);
      const bundled = await readFile(outFile, 'utf8');
      expect(bundled.length).toBeGreaterThan(100_000);
      expect(bundled).not.toContain('@oxc-parser/binding');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test('executes all 8 built-in and scaffolded third-party .flwplg plugins with streaming and LRU inside workerd', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'floway-plugins-workerd-'));
    try {
      const archivesBase64: Record<string, string> = {};
      for (const vendor of BUILTIN_UPSTREAM_VENDORS) {
        const built = await buildPluginArchive({
          builtin: vendor,
          outDir: join(directory, 'builtins'),
        });
        archivesBase64[vendor] = Buffer.from(built.archiveBytes).toString('base64');
      }

      const acmeDir = join(directory, 'acme-plugin');
      initPluginProject(acmeDir, {
        id: 'example.acme',
        kind: 'acme',
        displayName: 'Acme AI',
      });
      const acmeBuilt = await buildPluginArchive({
        configPath: join(acmeDir, 'floway.plugin.ts'),
        outDir: join(acmeDir, 'dist'),
      });
      archivesBase64.acme = Buffer.from(acmeBuilt.archiveBytes).toString('base64');

      const config = parse(await readFile(new URL('../../../wrangler.example.jsonc', import.meta.url), 'utf8')) as {
        compatibility_date: string;
        compatibility_flags: string[];
      };

      await execute(wranglerRequire.resolve('esbuild/bin/esbuild'), [
        fileURLToPath(new URL('./test-utils/plugins-workerd-worker.ts', import.meta.url)),
        '--bundle',
        '--format=esm',
        '--platform=node',
        '--conditions=workerd,worker,import',
        '--external:cloudflare:*',
        '--external:node:*',
        '--external:crypto',
        `--outfile=${join(directory, 'worker.js')}`,
      ]);

      await writeFile(
        join(directory, 'archives.json'),
        JSON.stringify(archivesBase64),
      );
      await writeFile(
        join(directory, 'upstream.js'),
        'import { upstreamWorker } from "./worker.js"; export default upstreamWorker;\n',
      );
      await writeFile(
        join(directory, 'subject.js'),
        'import { subjectWorker } from "./worker.js"; export default subjectWorker;\n',
      );
      await writeFile(
        join(directory, 'runner.js'),
        `export {
          allBuiltinsLoadAndRollbackInWorkerd,
          customAndCopilotStreamingAndDynamicRouteInWorkerd,
          thirdPartyPluginLazyColdStartAndLruInWorkerd,
        } from "./worker.js";\n`,
      );

      const compat = `compatibilityDate = ${JSON.stringify(config.compatibility_date)},
    compatibilityFlags = ${JSON.stringify(config.compatibility_flags)},`;

      const configPath = join(directory, 'config.capnp');
      await writeFile(configPath, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "upstream", worker = (
      ${compat}
      modules = [
        (name = "upstream.js", esModule = embed "upstream.js"),
        (name = "worker.js", esModule = embed "worker.js"),
      ]
    )),
    (name = "subject", worker = (
      ${compat}
      bindings = [(name = "UPSTREAM", service = "upstream")],
      modules = [
        (name = "subject.js", esModule = embed "subject.js"),
        (name = "worker.js", esModule = embed "worker.js"),
      ]
    )),
    (name = "runner", worker = (
      ${compat}
      bindings = [
        (name = "SUBJECT", service = "subject"),
        (name = "ARCHIVES_JSON", text = embed "archives.json"),
      ],
      modules = [
        (name = "runner.js", esModule = embed "runner.js"),
        (name = "worker.js", esModule = embed "worker.js"),
      ]
    )),
  ]
);
`);

      const { stdout, stderr } = await execute(
        wranglerRequire.resolve('workerd/bin/workerd'),
        ['test', configPath],
        { timeout: 60_000 },
      );
      const output = stdout + stderr;
      expect(output, output).not.toContain('[ FAIL ]');
      expect(output.match(/\[ PASS \]/g), output).toHaveLength(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
