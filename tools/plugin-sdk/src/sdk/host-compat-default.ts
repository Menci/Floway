import { readFileSync } from 'node:fs';

import { parseHostCompatTable } from './compat-diff.ts';
import type { HostCompatTable } from '@floway-dev/gateway-plugins-shared';

export type HostCompatTableLoader = () => Promise<HostCompatTable> | HostCompatTable;

let defaultLoader: HostCompatTableLoader | null = null;
let cachedTable: HostCompatTable | null = null;

export const setDefaultHostCompatLoader = (loader: HostCompatTableLoader): void => {
  defaultLoader = loader;
  cachedTable = null;
};

export const loadHostCompatJson = (filePathOrUrl: string | URL): HostCompatTable => {
  const raw: unknown = JSON.parse(readFileSync(filePathOrUrl, 'utf8'));
  return parseHostCompatTable(raw, String(filePathOrUrl));
};

export const getDefaultHostCompatTable = async (): Promise<HostCompatTable> => {
  if (cachedTable !== null) return cachedTable;
  if (defaultLoader === null) {
    throw new Error(
      'Default host compatibility table loader is not configured. Import via `@floway-dev/plugin-sdk` or pass `hostCompatTable` explicitly.',
    );
  }
  cachedTable = await defaultLoader();
  return cachedTable;
};
