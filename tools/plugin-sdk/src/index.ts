// Core Floway plugin architecture invariant:
// Plugins ALWAYS adapt to the host; the host may freely break plugin
// compatibility at any time without backwards-compatibility shims.

export { auditPluginBundleJs } from './audit.ts';
export {
  allowedHostSpecifiersForSide,
  b2FactoryPlugin,
  transformChunkToB2Factory,
  type B2FactoryBuildCapture,
  type B2FactoryPluginOptions,
  type TransformToB2FactoryOptions,
  type TransformToB2FactoryResult,
} from './b2-factory-plugin.ts';
export {
  BUILTIN_UPSTREAM_VENDORS,
  buildPluginArchive,
  type BuiltinUpstreamVendor,
  type BuildPluginOptions,
  type BuildPluginResult,
} from './builder.ts';
export {
  checkPluginArchive,
  type PluginArchiveCheckResult,
} from './checker.ts';
export {
  defineFlowayPlugin,
  flowayPluginConfigSchema,
  parseFlowayPluginConfig,
  type FlowayPluginConfig,
  type FlowayPluginServerConfig,
  type FlowayPluginWebConfig,
} from './config.ts';
export {
  formatHostCompatModule,
  generateHostCompatTable,
  normalizeTypeSignature,
  syncHostCompatFile,
  type GenerateHostCompatOptions,
  type SyncHostCompatOptions,
  type SyncHostCompatResult,
} from './host-compat-gen.ts';
export {
  initPluginProject,
  type InitPluginOptions,
  type InitPluginResult,
} from './init.ts';
