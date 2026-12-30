import { isInternalHostModule } from './host-import.ts';
import type { PluginContributions, PluginManifest } from './manifest.ts';
import type { PluginDiagnosticItem, PluginSide } from './report.ts';

export type PluginCompatInput = Pick<PluginManifest, 'hostCompat' | 'internalHostModules'>;

export interface HostCompatTable {
  readonly hostContractEpoch: number;
  readonly packages: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

type HostContractTypeMap = Readonly<Record<string, readonly string[]>>;

type SideHostContractTypes = Readonly<Record<PluginSide, HostContractTypeMap>>;

type PluginContributionKey = keyof PluginContributions;

// Pure TypeScript contract types defining host-invoked plugin callbacks and
// context shapes. Type-only imports are erased at compile time, so plugins can
// satisfy these contracts with zero runtime imports from the owning package.
// `host-compat-gen` fingerprints every symbol listed here, and the plugin
// builder stamps the applicable base and declared-contribution hashes into
// `manifest.hostCompat`.
const HOST_BASE_CONTRACT_TYPES: SideHostContractTypes = {
  server: {
    '@floway-dev/gateway-plugins-shared': [
      'PluginBaseContext',
      'PluginFileStore',
      'PluginKvStore',
      'PluginModule',
      'PluginServerContext',
    ],
  },
  web: {
    '@floway-dev/gateway-plugins-shared': ['PluginBaseContext', 'PluginModule'],
  },
};

const HOST_CONTRIBUTION_CONTRACT_TYPES: Readonly<
  Record<PluginContributionKey, SideHostContractTypes>
> = {
  upstreams: {
    server: {
      '@floway-dev/upstream': [
        'UpstreamGetModelsOptions',
        'UpstreamRegistration',
        'UpstreamScheduledOptions',
      ],
      '@floway-dev/upstream-control-plane': [
        'AnyUpstreamControlPlaneRegistration',
        'BlueprintUpstreamRecordBase',
        'SerializedUpstreamRecordBase',
        'UpstreamControlPlaneRouteDeps',
      ],
    },
    web: {
      '@floway-dev/upstream-web': [
        'UpstreamConfigSectionProps',
        'UpstreamWebRegistration',
      ],
    },
  },
  customModelMetadata: {
    server: {
      '@floway-dev/upstream-custom-shared': [
        'CustomModelMetadataContext',
        'CustomModelMetadataEnricher',
        'CustomModelMetadataEntry',
      ],
    },
    web: {},
  },
  modelsCatalog: {
    server: {
      '@floway-dev/gateway-data-plane/models-catalog': [
        'CatalogUpstreamMeta',
        'ModelsCatalogApiKey',
        'ModelsCatalogContribution',
        'ModelsCatalogEntry',
        'ModelsCatalogFormatter',
        'ModelsCatalogRequestContext',
        'ModelsCatalogTransform',
        'ModelsCatalogUser',
        'PublicModel',
        'PublicModelAliasedFrom',
        'UpstreamModel',
      ],
    },
    web: {},
  },
  pipelineStages: {
    server: {
      '@floway-dev/gateway-data-plane/pipeline-stages': [
        'GatewayRequest',
        'GatewayServices',
        'InboundHttpResponse',
        'InboundProtocolResponse',
        'PluginPipelineStep',
      ],
    },
    web: {},
  },
  scheduledJobs: {
    server: {
      '@floway-dev/gateway-plugins-shared': [
        'PluginScheduledJobHandler',
        'ScheduledJobRunContext',
      ],
    },
    web: {},
  },
  controlRoutes: {
    server: {
      '@floway-dev/gateway-plugins-shared': [
        'PluginControlRoutesAuth',
        'PluginControlRoutesAuthMethod',
        'PluginControlRoutesUser',
        'PluginControlRoutesVars',
      ],
    },
    web: {},
  },
  panel: {
    server: {},
    web: {
      '@floway-dev/gateway-plugins-shared': [
        'PluginPanelFetch',
        'PluginPanelLoadContext',
        'PluginPanelLoader',
        'PluginPanelProps',
      ],
    },
  },
};

const isContributionDeclared = (
  contributions: PluginContributions,
  key: PluginContributionKey,
): boolean => {
  switch (key) {
  case 'upstreams':
    return (contributions.upstreams?.length ?? 0) > 0;
  case 'customModelMetadata':
    return contributions.customModelMetadata !== undefined;
  case 'modelsCatalog':
    return contributions.modelsCatalog !== undefined;
  case 'pipelineStages':
    return (contributions.pipelineStages?.length ?? 0) > 0;
  case 'scheduledJobs':
    return (contributions.scheduledJobs?.length ?? 0) > 0;
  case 'controlRoutes':
    return contributions.controlRoutes !== undefined;
  case 'panel':
    return contributions.panel !== undefined;
  }
};

export const hasDeclaredContribution = (
  contributions: PluginContributions,
  contributionType: string,
): boolean =>
  Object.hasOwn(HOST_CONTRIBUTION_CONTRACT_TYPES, contributionType)
  && isContributionDeclared(contributions, contributionType as PluginContributionKey);
const mergeContractTypeMap = (
  target: Record<string, Set<string>>,
  source: HostContractTypeMap,
): void => {
  for (const [specifier, symbols] of Object.entries(source)) {
    let set = Object.hasOwn(target, specifier) ? target[specifier] : undefined;
    if (set === undefined) {
      set = new Set<string>();
      target[specifier] = set;
    }
    for (const symbol of symbols) {
      set.add(symbol);
    }
  }
};

export const collectDeclaredHostContractTypes = (
  side: PluginSide,
): Readonly<Record<string, ReadonlySet<string>>> => {
  const result: Record<string, Set<string>> = {};
  mergeContractTypeMap(result, HOST_BASE_CONTRACT_TYPES[side]);
  for (const contract of Object.values(HOST_CONTRIBUTION_CONTRACT_TYPES)) {
    mergeContractTypeMap(result, contract[side]);
  }
  return result;
};

export const collectRequiredHostContractTypes = (
  side: PluginSide,
  contributions: PluginContributions,
): Readonly<Record<string, ReadonlySet<string>>> => {
  const result: Record<string, Set<string>> = {};
  mergeContractTypeMap(result, HOST_BASE_CONTRACT_TYPES[side]);
  for (const key of Object.keys(HOST_CONTRIBUTION_CONTRACT_TYPES) as PluginContributionKey[]) {
    if (isContributionDeclared(contributions, key)) {
      mergeContractTypeMap(result, HOST_CONTRIBUTION_CONTRACT_TYPES[key][side]);
    }
  }
  return result;
};

const FNV1A_32_PRIME = 0x01000193;

const fnv1a32Hex = (input: string, seed: number): string => {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    hash ^= code & 0xff;
    hash = Math.imul(hash, FNV1A_32_PRIME);
    if (code > 0xff) {
      hash ^= code >>> 8;
      hash = Math.imul(hash, FNV1A_32_PRIME);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

export const computeServerCompatFingerprint = (
  manifest: PluginCompatInput,
  hostTable: HostCompatTable,
): string => {
  const parts = [`epoch:${hostTable.hostContractEpoch}`];
  const requiredPackages = manifest.hostCompat.server;
  const declaredInternal = new Set(manifest.internalHostModules?.server ?? []);
  if (requiredPackages !== undefined) {
    for (const packageName of Object.keys(requiredPackages).sort()) {
      const hostSymbols = Object.hasOwn(hostTable.packages, packageName)
        ? hostTable.packages[packageName]
        : undefined;
      const internalState = isInternalHostModule('server', packageName)
        ? (declaredInternal.has(packageName) ? 'internal:declared' : 'internal:undeclared')
        : 'standard';
      parts.push(`level:${packageName.length}:${packageName}\x00${internalState}`);
      const symbolNames = Object.keys(requiredPackages[packageName]!).sort();
      if (symbolNames.length === 0) {
        const packageState = hostSymbols !== undefined ? '<present>' : '<missing-package>';
        parts.push(`${packageName.length}:${packageName}\x000:\x00${packageState.length}:${packageState}`);
        continue;
      }
      for (const symbolName of symbolNames) {
        const hostHash = hostSymbols === undefined
          ? '<missing-package>'
          : Object.hasOwn(hostSymbols, symbolName)
            ? hostSymbols[symbolName]!
            : '<missing-symbol>';
        parts.push(
          `${packageName.length}:${packageName}\x00${symbolName.length}:${symbolName}\x00${hostHash.length}:${hostHash}`,
        );
      }
    }
  }
  const input = parts.join('\n');
  return fnv1a32Hex(input, 0x811c9dc5) + fnv1a32Hex(`${input}\x00v2`, 0x050c5d1f);
};

export const evaluateHostCompatSide = (
  side: PluginSide,
  manifest: PluginCompatInput,
  hostTable: HostCompatTable,
): readonly PluginDiagnosticItem[] => {
  const diagnostics: PluginDiagnosticItem[] = [];
  const { hostCompat, internalHostModules } = manifest;

  if (hostCompat.hostContractEpoch !== hostTable.hostContractEpoch) {
    diagnostics.push({
      side,
      severity: 'error',
      code: 'CONTRACT_EPOCH_MISMATCH',
      message: `Plugin targets host contract epoch ${hostCompat.hostContractEpoch}, but host requires epoch ${hostTable.hostContractEpoch}.`,
    });
  }

  const requiredPackages = hostCompat[side];
  if (requiredPackages === undefined) return diagnostics;

  const declaredInternal = new Set(internalHostModules?.[side] ?? []);

  for (const [packageName, requiredSymbols] of Object.entries(requiredPackages)) {
    if (!Object.hasOwn(hostTable.packages, packageName)) {
      diagnostics.push({
        side,
        severity: 'error',
        code: 'MISSING_HOST_PACKAGE',
        packageName,
        message: `Host does not expose required ${side} package "${packageName}".`,
      });
      continue;
    }

    if (isInternalHostModule(side, packageName) && !declaredInternal.has(packageName)) {
      diagnostics.push({
        side,
        severity: 'error',
        code: 'UNDECLARED_INTERNAL_HOST_MODULE',
        packageName,
        message: `Plugin imports internal ${side} host module "${packageName}" without declaring it in internalHostModules.${side}.`,
      });
    }

    const hostSymbols = hostTable.packages[packageName]!;
    for (const [symbolName, expectedHash] of Object.entries(requiredSymbols)) {
      if (!Object.hasOwn(hostSymbols, symbolName)) {
        diagnostics.push({
          side,
          severity: 'error',
          code: 'MISSING_HOST_SYMBOL',
          packageName,
          symbolName,
          message: `Host package "${packageName}" does not export required symbol "${symbolName}".`,
        });
      } else if (hostSymbols[symbolName] !== expectedHash) {
        diagnostics.push({
          side,
          severity: 'warning',
          code: 'HOST_SYMBOL_SIGNATURE_CHANGED',
          packageName,
          symbolName,
          message: `Host symbol "${symbolName}" in "${packageName}" changed signature since this plugin was built.`,
          detail: `expected ${expectedHash}, host has ${hostSymbols[symbolName]!}`,
        });
      }
    }
  }

  return diagnostics;
};
