import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parse } from 'jsonc-parser';
import { expect, test } from 'vitest';

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));

test('OAuth single-flight detach/timeout and per-request WeakMap bindings hold across live workerd IoContexts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'floway-pipeline-workerd-'));
  try {
    const config = parse(await readFile(new URL('../../../wrangler.example.jsonc', import.meta.url), 'utf8')) as {
      compatibility_date: string;
      compatibility_flags: string[];
    };
    await execute(wranglerRequire.resolve('esbuild/bin/esbuild'), [
      fileURLToPath(new URL('./test-utils/pipeline-runtime-worker.ts', import.meta.url)),
      '--bundle',
      '--format=esm',
      '--platform=node',
      `--banner:js=globalThis.process.env.VITEST = ${JSON.stringify(process.env.VITEST ?? '')};`,
      `--outfile=${join(directory, 'worker.js')}`,
    ]);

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
        concurrentWaiterAbortAndJoin,
        hungRefreshTimeoutAndRecovery,
        noDetachNeverPublishesFlight,
        perRequestWeakMapBindingsIsolation,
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
      bindings = [(name = "SUBJECT", service = "subject")],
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
      { timeout: 30_000 },
    );
    const output = stdout + stderr;
    expect(output, output).not.toContain('[ FAIL ]');
    expect(output.match(/\[ PASS \]/g), output).toHaveLength(4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 40_000);
