import {
  checkPluginArchiveCore,
  type PluginArchiveCheckOptions,
  type PluginArchiveCheckResult,
} from './checker-core.ts';
import { HOST_SERVER_IMPORT } from '@floway-dev/gateway-plugins';
import { HOST_COMPAT_TABLE, type HostCompatTable } from '@floway-dev/gateway-plugins-shared';

export type { PluginArchiveCheckOptions, PluginArchiveCheckResult };

export const checkPluginArchive = (
  archiveBytes: Uint8Array,
  hostTable: HostCompatTable = HOST_COMPAT_TABLE,
  options: PluginArchiveCheckOptions = {},
): PluginArchiveCheckResult =>
  checkPluginArchiveCore(archiveBytes, hostTable, {
    ...options,
    serverHostImport: options.serverHostImport === undefined
      ? HOST_SERVER_IMPORT
      : options.serverHostImport,
  });
