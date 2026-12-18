import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseJsonc } from 'jsonc-parser';
import { test } from 'vitest';

import { parseCommand, workerdConfig } from '../../src/local-demo/cli.ts';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

test('local demo selects workerd explicitly and validates ports', () => {
  assertEquals(parseCommand(['up', '--runtime', 'workerd', '--gateway-port', '18788', '--web-port', '15174']), {
    name: 'up', runtime: 'workerd', gatewayPort: 18788, webPort: 15174,
  });
  assertThrows(() => parseCommand(['up', '--runtime', 'workers']), Error);
  assertThrows(() => parseCommand(['up', '--gateway-port', '0']), Error);
  assertThrows(() => parseCommand(['up', '--gateway-port', '5174', '--web-port', '5174']), Error);
});

test('local demo workerd config mirrors wrangler.example.jsonc ASSETS topology for SDK routes', () => {
  const example = parseJsonc(readFileSync(join(REPO_ROOT, 'wrangler.example.jsonc'), 'utf8')) as {
    assets: {
      directory: string;
      binding: string;
      html_handling: string;
      not_found_handling: string;
      run_worker_first: string[];
    };
  };
  const config = workerdConfig('/demo/root') as { assets: typeof example.assets };
  assertEquals(config.assets, {
    directory: join('/demo/root', example.assets.directory),
    binding: example.assets.binding,
    html_handling: example.assets.html_handling,
    not_found_handling: example.assets.not_found_handling,
    run_worker_first: example.assets.run_worker_first,
  });
});
