import { describe, expect, test } from 'vitest';

import {
  collectDeclaredHostContractTypes,
  collectRequiredHostContractTypes,
  computePluginOverallStatus,
  computeServerCompatFingerprint,
  evaluateHostCompatSide,
  HOST_COMPAT_TABLE,
  isInternalHostModule,
  type HostCompatTable,
} from '../src/index.ts';

const HOST_TABLE: HostCompatTable = {
  hostContractEpoch: 2,
  packages: {
    '@floway-dev/upstream': {
      upstreamRegistry: 'hash-a',
      operationOk: 'hash-b',
    },
    '@floway-dev/upstream-web': {
      defineUpstreamWebRegistration: 'hash-web-1',
    },
  },
};

describe('evaluateHostCompatSide', () => {
  test('reports errors for epoch mismatch, missing package, and missing symbol, and warnings for signature drift', () => {
    const diagnostics = evaluateHostCompatSide(
      'server',
      {
        hostCompat: {
          hostContractEpoch: 1,
          server: {
            '@floway-dev/missing': { foo: '1' },
            '@floway-dev/upstream': {
              upstreamRegistry: 'hash-a-old',
              removedSymbol: 'hash-x',
            },
            constructor: { toString: 'prototype-trick' },
          },
        },
      },
      HOST_TABLE,
    );

    expect(diagnostics.map(d => ({
      side: d.side,
      severity: d.severity,
      code: d.code,
      packageName: d.packageName,
      symbolName: d.symbolName,
    }))).toEqual([
      { side: 'server', severity: 'error', code: 'CONTRACT_EPOCH_MISMATCH', packageName: undefined, symbolName: undefined },
      { side: 'server', severity: 'error', code: 'MISSING_HOST_PACKAGE', packageName: '@floway-dev/missing', symbolName: undefined },
      { side: 'server', severity: 'warning', code: 'HOST_SYMBOL_SIGNATURE_CHANGED', packageName: '@floway-dev/upstream', symbolName: 'upstreamRegistry' },
      { side: 'server', severity: 'error', code: 'MISSING_HOST_SYMBOL', packageName: '@floway-dev/upstream', symbolName: 'removedSymbol' },
      { side: 'server', severity: 'error', code: 'MISSING_HOST_PACKAGE', packageName: 'constructor', symbolName: undefined },
    ]);
  });

  test('reports UNDECLARED_INTERNAL_HOST_MODULE when an internal host module is imported without declaration', () => {
    const tableWithHttp: HostCompatTable = {
      hostContractEpoch: 2,
      packages: {
        ...HOST_TABLE.packages,
        '@floway-dev/http': { fetchOnStream: 'hash-http-1' },
      },
    };
    const hostCompat = {
      hostContractEpoch: 2,
      server: {
        '@floway-dev/upstream': { upstreamRegistry: 'hash-a' },
        '@floway-dev/http': { fetchOnStream: 'hash-http-1' },
      },
    };

    const undeclared = evaluateHostCompatSide('server', { hostCompat }, tableWithHttp);
    expect(undeclared).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'UNDECLARED_INTERNAL_HOST_MODULE',
        packageName: '@floway-dev/http',
      }),
    ]);

    const declared = evaluateHostCompatSide(
      'server',
      { hostCompat, internalHostModules: { server: ['@floway-dev/http'] } },
      tableWithHttp,
    );
    expect(declared).toEqual([]);
  });

  test('evaluates web side independently from server side', () => {
    const webDiagnostics = evaluateHostCompatSide(
      'web',
      {
        hostCompat: {
          hostContractEpoch: 2,
          server: { '@floway-dev/missing': { x: '1' } },
          web: { '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'hash-web-1' } },
        },
      },
      HOST_TABLE,
    );
    expect(webDiagnostics).toEqual([]);
  });
});

describe('computePluginOverallStatus', () => {
  test('derives disabled, active, partial, and incompatible overall states including standby and partial contribution errors', () => {
    expect(computePluginOverallStatus(false, 'disabled', 'disabled', false)).toBe('disabled');
    expect(computePluginOverallStatus(true, 'active', 'compatible', false)).toBe('active');
    expect(computePluginOverallStatus(true, 'active', 'warning', false)).toBe('active');
    expect(computePluginOverallStatus(true, 'standby', 'compatible', false)).toBe('active');
    expect(computePluginOverallStatus(true, 'standby', 'not-provided', false)).toBe('active');
    expect(computePluginOverallStatus(true, 'active', 'not-provided', false)).toBe('active');
    expect(computePluginOverallStatus(true, 'not-provided', 'compatible', false)).toBe('active');
    expect(computePluginOverallStatus(true, 'active', 'compatible', true)).toBe('partial');
    expect(computePluginOverallStatus(true, 'standby', 'compatible', true)).toBe('partial');
    expect(computePluginOverallStatus(true, 'standby', 'incompatible', false)).toBe('partial');
    expect(computePluginOverallStatus(true, 'active', 'incompatible', false)).toBe('partial');
    expect(computePluginOverallStatus(true, 'failed', 'compatible', false)).toBe('partial');
    expect(computePluginOverallStatus(true, 'incompatible', 'incompatible', false)).toBe('incompatible');
    expect(computePluginOverallStatus(true, 'failed', 'not-provided', false)).toBe('incompatible');
  });
});

describe('computeServerCompatFingerprint', () => {
  test('is deterministic across key insertion orders and ignores unrelated host packages and symbols', () => {
    const compatA = {
      hostContractEpoch: 2,
      server: {
        '@floway-dev/upstream': { operationOk: 'ignored-a', upstreamRegistry: 'ignored-b' },
        '@floway-dev/http': { fetchOnStream: 'ignored-c' },
      },
    };
    const compatB = {
      hostContractEpoch: 2,
      server: {
        '@floway-dev/http': { fetchOnStream: 'ignored-c' },
        '@floway-dev/upstream': { upstreamRegistry: 'ignored-b', operationOk: 'ignored-a' },
      },
      web: { '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'web-only' } },
    };

    const hostWithExtras: HostCompatTable = {
      hostContractEpoch: 2,
      packages: {
        ...HOST_TABLE.packages,
        '@floway-dev/upstream': {
          ...HOST_TABLE.packages['@floway-dev/upstream']!,
          unrelatedSymbol: 'extra-hash',
        },
        '@floway-dev/http': { fetchOnStream: 'http-hash-1' },
        '@floway-dev/unrelated': { anything: 'zzz' },
      },
    };
    const hostMinimal: HostCompatTable = {
      hostContractEpoch: 2,
      packages: {
        '@floway-dev/upstream': { upstreamRegistry: 'hash-a', operationOk: 'hash-b' },
        '@floway-dev/http': { fetchOnStream: 'http-hash-1' },
      },
    };

    const fpA = computeServerCompatFingerprint({ hostCompat: compatA }, hostWithExtras);
    const fpB = computeServerCompatFingerprint({ hostCompat: compatB }, hostMinimal);
    expect(fpA).toMatch(/^[0-9a-f]{16}$/);
    expect(fpA).toBe(fpB);
  });

  test('changes when host epoch, referenced symbol hash, or missing host package/symbol state changes', () => {
    const compat = {
      hostContractEpoch: 2,
      server: {
        '@floway-dev/upstream': { upstreamRegistry: 'hash-a', operationOk: 'hash-b' },
      },
    };

    const base = computeServerCompatFingerprint({ hostCompat: compat }, HOST_TABLE);
    const epochChanged = computeServerCompatFingerprint({ hostCompat: compat }, { ...HOST_TABLE, hostContractEpoch: 3 });
    const hashChanged = computeServerCompatFingerprint({ hostCompat: compat }, {
      ...HOST_TABLE,
      packages: {
        ...HOST_TABLE.packages,
        '@floway-dev/upstream': { upstreamRegistry: 'hash-a-v2', operationOk: 'hash-b' },
      },
    });
    const symbolMissing = computeServerCompatFingerprint({ hostCompat: compat }, {
      ...HOST_TABLE,
      packages: {
        ...HOST_TABLE.packages,
        '@floway-dev/upstream': { upstreamRegistry: 'hash-a' },
      },
    });
    const packageMissing = computeServerCompatFingerprint({ hostCompat: compat }, {
      ...HOST_TABLE,
      packages: {},
    });

    expect(new Set([base, epochChanged, hashChanged, symbolMissing, packageMissing]).size).toBe(5);

    const internalCompat = {
      hostContractEpoch: 2,
      server: {
        '@floway-dev/http': { fetchOnStream: 'http-hash-1' },
      },
    };
    const hostWithHttp: HostCompatTable = {
      ...HOST_TABLE,
      packages: {
        ...HOST_TABLE.packages,
        '@floway-dev/http': { fetchOnStream: 'http-hash-1' },
      },
    };
    const undeclaredInternalFp = computeServerCompatFingerprint({ hostCompat: internalCompat }, hostWithHttp);
    const declaredInternalFp = computeServerCompatFingerprint(
      { hostCompat: internalCompat, internalHostModules: { server: ['@floway-dev/http'] } },
      hostWithHttp,
    );
    expect(undeclaredInternalFp).not.toBe(declaredInternalFp);
  });
});

describe('host contract type registry & compatibility evaluation', () => {
  test('collectRequiredHostContractTypes includes base contracts always and contribution contracts only when declared', () => {
    const minimalServer = collectRequiredHostContractTypes('server', {});
    expect(Object.keys(minimalServer)).toEqual(['@floway-dev/gateway-plugins-shared']);
    expect([...minimalServer['@floway-dev/gateway-plugins-shared']!].sort()).toEqual([
      'PluginBaseContext',
      'PluginFileStore',
      'PluginKvStore',
      'PluginModule',
      'PluginServerContext',
    ]);

    const minimalWeb = collectRequiredHostContractTypes('web', {});
    expect(Object.keys(minimalWeb)).toEqual(['@floway-dev/gateway-plugins-shared']);
    expect([...minimalWeb['@floway-dev/gateway-plugins-shared']!].sort()).toEqual([
      'PluginBaseContext',
      'PluginModule',
    ]);

    const emptyUpstreamsServer = collectRequiredHostContractTypes('server', { upstreams: [] });
    expect(Object.keys(emptyUpstreamsServer)).toEqual(['@floway-dev/gateway-plugins-shared']);

    const withUpstreamsServer = collectRequiredHostContractTypes('server', {
      upstreams: [{ kind: 'acme.demo:demo', displayName: 'Demo' }],
    });
    expect(Object.keys(withUpstreamsServer).sort()).toEqual([
      '@floway-dev/gateway-plugins-shared',
      '@floway-dev/upstream',
      '@floway-dev/upstream-control-plane',
    ]);
    expect(withUpstreamsServer['@floway-dev/upstream']?.has('UpstreamRegistration')).toBe(true);
    expect(withUpstreamsServer['@floway-dev/upstream-control-plane']?.has('AnyUpstreamControlPlaneRegistration')).toBe(true);

    const withUpstreamsWeb = collectRequiredHostContractTypes('web', {
      upstreams: [{ kind: 'acme.demo:demo', displayName: 'Demo' }],
    });
    expect(Object.keys(withUpstreamsWeb).sort()).toEqual([
      '@floway-dev/gateway-plugins-shared',
      '@floway-dev/upstream-web',
    ]);
    expect(withUpstreamsWeb['@floway-dev/upstream-web']?.has('UpstreamWebRegistration')).toBe(true);

    const withMetaServer = collectRequiredHostContractTypes('server', {
      customModelMetadata: {},
    });
    expect(Object.keys(withMetaServer).sort()).toEqual([
      '@floway-dev/gateway-plugins-shared',
      '@floway-dev/upstream-custom-shared',
    ]);
    expect([...withMetaServer['@floway-dev/upstream-custom-shared']!].sort()).toEqual([
      'CustomModelMetadataContext',
      'CustomModelMetadataEnricher',
      'CustomModelMetadataEntry',
    ]);

    const withMetaWeb = collectRequiredHostContractTypes('web', {
      customModelMetadata: {},
    });
    expect(Object.keys(withMetaWeb)).toEqual(['@floway-dev/gateway-plugins-shared']);

    const withControlRoutesServer = collectRequiredHostContractTypes('server', {
      controlRoutes: { auth: 'admin' },
    });
    expect(Object.keys(withControlRoutesServer)).toEqual(['@floway-dev/gateway-plugins-shared']);
    expect(withControlRoutesServer['@floway-dev/gateway-plugins-shared']?.has('PluginControlRoutesVars')).toBe(true);
    expect(withControlRoutesServer['@floway-dev/gateway-plugins-shared']?.has('PluginBaseContext')).toBe(true);

    const withPanelWeb = collectRequiredHostContractTypes('web', {
      panel: {},
    });
    expect(Object.keys(withPanelWeb)).toEqual(['@floway-dev/gateway-plugins-shared']);
    expect(withPanelWeb['@floway-dev/gateway-plugins-shared']).toEqual(new Set([
      ...minimalWeb['@floway-dev/gateway-plugins-shared']!,
      'PluginPanelFetch',
      'PluginPanelLoadContext',
      'PluginPanelLoader',
      'PluginPanelProps',
    ]));

    const withModelsCatalogServer = collectRequiredHostContractTypes('server', {
      modelsCatalog: { transforms: [{ id: 'acme.demo:hide-beta' }] },
    });
    expect(Object.keys(withModelsCatalogServer).sort()).toEqual([
      '@floway-dev/gateway-data-plane/models-catalog',
      '@floway-dev/gateway-plugins-shared',
    ]);
    expect(withModelsCatalogServer['@floway-dev/gateway-data-plane/models-catalog']?.has('ModelsCatalogTransform')).toBe(true);
    expect(withModelsCatalogServer['@floway-dev/gateway-data-plane/models-catalog']?.has('PublicModelAliasedFrom')).toBe(true);

    const withModelsCatalogFormatterServer = collectRequiredHostContractTypes('server', {
      modelsCatalog: { formatters: [{ id: 'acme.demo:acme-feed' }] },
    });
    expect(withModelsCatalogFormatterServer['@floway-dev/gateway-data-plane/models-catalog']?.has('ModelsCatalogFormatter')).toBe(true);

    const withModelsCatalogWeb = collectRequiredHostContractTypes('web', {
      modelsCatalog: { transforms: [{ id: 'acme.demo:hide-beta' }] },
    });
    expect(Object.keys(withModelsCatalogWeb)).toEqual(['@floway-dev/gateway-plugins-shared']);

    const withPipelineStagesServer = collectRequiredHostContractTypes('server', {
      pipelineStages: [{ id: 'acme.demo:guard', anchor: 'before-read-body' }],
    });
    expect(Object.keys(withPipelineStagesServer).sort()).toEqual([
      '@floway-dev/gateway-data-plane/pipeline-stages',
      '@floway-dev/gateway-plugins-shared',
    ]);
    expect(withPipelineStagesServer['@floway-dev/gateway-data-plane/pipeline-stages']?.has('PluginPipelineStep')).toBe(true);

    const withScheduledJobsServer = collectRequiredHostContractTypes('server', {
      scheduledJobs: [{ id: 'acme.demo:tick', intervalMs: 60_000 }],
    });
    expect(Object.keys(withScheduledJobsServer)).toEqual(['@floway-dev/gateway-plugins-shared']);
    expect(withScheduledJobsServer['@floway-dev/gateway-plugins-shared']).toEqual(new Set([
      ...minimalServer['@floway-dev/gateway-plugins-shared']!,
      'PluginScheduledJobHandler',
      'ScheduledJobRunContext',
    ]));

    for (const side of ['server', 'web'] as const) {
      for (const specifier of Object.keys(collectDeclaredHostContractTypes(side))) {
        expect(isInternalHostModule(side, specifier)).toBe(false);
      }
    }
  });

  test('evaluateHostCompatSide and computeServerCompatFingerprint handle contract-type-only packages without internal-module errors', () => {
    const sharedSymbols = HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!;
    const manifest = {
      hostCompat: {
        hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch,
        server: {
          '@floway-dev/gateway-plugins-shared': {
            PluginBaseContext: sharedSymbols.PluginBaseContext!,
          },
        },
      },
    };

    expect(evaluateHostCompatSide('server', manifest, HOST_COMPAT_TABLE)).toEqual([]);

    const driftedTable: HostCompatTable = {
      ...HOST_COMPAT_TABLE,
      packages: {
        ...HOST_COMPAT_TABLE.packages,
        '@floway-dev/gateway-plugins-shared': {
          ...sharedSymbols,
          PluginBaseContext: '0000000000',
        },
      },
    };
    expect(evaluateHostCompatSide('server', manifest, driftedTable)).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'warning',
        code: 'HOST_SYMBOL_SIGNATURE_CHANGED',
        packageName: '@floway-dev/gateway-plugins-shared',
        symbolName: 'PluginBaseContext',
      }),
    ]);
    expect(computeServerCompatFingerprint(manifest, driftedTable)).not.toBe(
      computeServerCompatFingerprint(manifest, HOST_COMPAT_TABLE),
    );

    const { PluginBaseContext: _removed, ...sharedWithoutBase } = sharedSymbols;
    const removedTable: HostCompatTable = {
      ...HOST_COMPAT_TABLE,
      packages: {
        ...HOST_COMPAT_TABLE.packages,
        '@floway-dev/gateway-plugins-shared': sharedWithoutBase,
      },
    };
    expect(evaluateHostCompatSide('server', manifest, removedTable)).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'MISSING_HOST_SYMBOL',
        packageName: '@floway-dev/gateway-plugins-shared',
        symbolName: 'PluginBaseContext',
      }),
    ]);
  });
});
