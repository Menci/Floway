import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Packaged bundles live at `<pkg>/dist/index.mjs` (1 level below package root);
// monorepo sources live at `<pkg>/src/sdk/*.ts` (2 levels below).
export const resolveSdkPackageRoot = (): string => {
  const oneUp = resolve(fileURLToPath(new URL('..', import.meta.url)));
  if (existsSync(resolve(oneUp, 'package.json'))) return oneUp;
  const twoUp = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  if (existsSync(resolve(twoUp, 'package.json'))) return twoUp;
  throw new Error(`Could not locate @floway-dev/plugin-sdk package root from ${import.meta.url}`);
};
