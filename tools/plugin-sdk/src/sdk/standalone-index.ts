import { join } from 'node:path';

import { loadHostCompatJson, setDefaultHostCompatLoader } from './host-compat-default.ts';
import { resolveSdkPackageRoot } from './sdk-root.ts';

// Load `host-compat.json` lazily on first build/check so the ~98 KB ABI table
// lives once in the packaged tarball rather than inside the bundled JS chunks.
setDefaultHostCompatLoader(() => loadHostCompatJson(join(resolveSdkPackageRoot(), 'host-compat.json')));

export {
  buildPluginArchive,
  type BuildPluginOptions,
  type BuildPluginResult,
} from './builder.ts';
export {
  checkPluginArchive,
  discoverSinglePluginArchive,
  type CheckPluginArchiveOptions,
  type PluginArchiveCheckResult,
} from './checker.ts';
export {
  runSdkCli,
  type CliStreams,
} from './cli-commands.ts';
export {
  diffHostCompatTables,
  formatHostCompatDiff,
  parseHostCompatTable,
  type HostCompatDiff,
  type HostCompatSymbolChange,
  type HostCompatSymbolRef,
} from './compat-diff.ts';
export {
  defineFlowayPlugin,
  type FlowayPluginConfig,
  type FlowayPluginServerConfig,
  type FlowayPluginWebConfig,
} from './config.ts';
export type { UpstreamPluginContext } from './context.ts';
export {
  buildAdminAuthHeaders,
  loadFlowayAdminConfig,
  loadFlowayUrl,
  readHttpErrorMessage,
  type FlowayAdminConfig,
  type LoadFlowayAdminOptions,
  type LoadFlowayUrlOptions,
} from './env.ts';
export {
  initPluginProject,
  type InitPluginOptions,
  type InitPluginResult,
} from './init.ts';
export {
  updatePluginSdk,
  type CommandRunner,
  type CommandRunResult,
  type UpdatePluginSdkOptions,
  type UpdatePluginSdkResult,
} from './update-sdk.ts';
export {
  uploadPluginArchive,
  type UploadPluginOptions,
  type UploadPluginResult,
} from './upload.ts';
export type {
  HostCompatTable,
  PluginBaseContext,
  PluginContributions,
  PluginDiagnosticCode,
  PluginDiagnosticItem,
  PluginDiagnosticSeverity,
  PluginHostCompat,
  PluginManifest,
  PluginModule,
  PluginOverallStatus,
  PluginRuntimeReport,
  PluginSdkMeta,
  PluginServerStatus,
  PluginSide,
  PluginUpstreamContribution,
  PluginUsageRef,
  PluginWebStatus,
} from '@floway-dev/gateway-plugins-shared';
