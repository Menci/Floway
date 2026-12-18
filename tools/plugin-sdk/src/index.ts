import './repo/register-host-compat.ts';

export {
  buildBuiltinPluginArchive,
  discoverBuiltinUpstreamVendors,
  type BuildBuiltinPluginOptions,
} from './repo/builtin-builder.ts';
export { runRepoCli } from './repo/cli.ts';
export {
  checkHostCompatFile,
  generateHostCompatTable,
  writeHostCompatFile,
  type CheckHostCompatFileResult,
  type GenerateHostCompatOptions,
  type HostCompatFileOptions,
  type WriteHostCompatFileResult,
} from './repo/host-compat-gen.ts';
export {
  packSdkDistribution,
  type PackSdkOptions,
  type PackSdkResult,
} from './repo/pack-sdk.ts';
export {
  buildPluginArchive,
  type BuildPluginOptions,
  type BuildPluginResult,
} from './sdk/builder.ts';
export {
  checkPluginArchive,
  discoverSinglePluginArchive,
  type CheckPluginArchiveOptions,
  type PluginArchiveCheckResult,
} from './sdk/checker.ts';
export {
  runSdkCli,
  SDK_CLI_COMMANDS,
  type CliCommandContext,
  type CliCommandSpec,
  type CliOptionSpec,
  type CliStreams,
} from './sdk/cli-commands.ts';
export {
  diffHostCompatTables,
  formatHostCompatDiff,
  parseHostCompatTable,
  type HostCompatDiff,
  type HostCompatSymbolChange,
  type HostCompatSymbolRef,
} from './sdk/compat-diff.ts';
export {
  defineFlowayPlugin,
  type FlowayPluginConfig,
  type FlowayPluginServerConfig,
  type FlowayPluginWebConfig,
} from './sdk/config.ts';
export type { UpstreamPluginContext } from './sdk/context.ts';
export {
  buildAdminAuthHeaders,
  loadFlowayAdminConfig,
  loadFlowayUrl,
  readHttpErrorMessage,
  type FlowayAdminConfig,
  type LoadFlowayAdminOptions,
  type LoadFlowayUrlOptions,
} from './sdk/env.ts';
export {
  pluginFactoryBundler,
  transformChunkToPluginFactory,
  type PluginFactoryBundleCapture,
  type PluginFactoryBundlerOptions,
  type TransformToPluginFactoryOptions,
  type TransformToPluginFactoryResult,
} from './sdk/factory-bundle-plugin.ts';
export {
  initPluginProject,
  type InitPluginOptions,
  type InitPluginResult,
} from './sdk/init.ts';
export {
  updatePluginSdk,
  type CommandRunner,
  type CommandRunResult,
  type UpdatePluginSdkOptions,
  type UpdatePluginSdkResult,
} from './sdk/update-sdk.ts';
export {
  uploadPluginArchive,
  type UploadPluginOptions,
  type UploadPluginResult,
} from './sdk/upload.ts';
export type {
  HostCompatTable,
  PluginBaseContext,
  PluginModule,
  PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';
