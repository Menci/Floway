import { describe, expect, test } from 'vitest';

import {
  computePluginOverallStatus,
  evaluateHostCompatSide,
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
  test('returns no diagnostics when epoch, packages, and symbol hashes all match', () => {
    const diagnostics = evaluateHostCompatSide(
      'server',
      {
        hostContractEpoch: 2,
        server: {
          '@floway-dev/upstream': { upstreamRegistry: 'hash-a', operationOk: 'hash-b' },
        },
      },
      HOST_TABLE,
    );

    expect(diagnostics).toEqual([]);
  });

  test('reports errors for epoch mismatch, missing package, and missing symbol, and warnings for signature drift', () => {
    const diagnostics = evaluateHostCompatSide(
      'server',
      {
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

  test('evaluates web side independently from server side', () => {
    const webDiagnostics = evaluateHostCompatSide(
      'web',
      {
        hostContractEpoch: 2,
        server: { '@floway-dev/missing': { x: '1' } },
        web: { '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'hash-web-1' } },
      },
      HOST_TABLE,
    );
    expect(webDiagnostics).toEqual([]);
  });
});

describe('computePluginOverallStatus', () => {
  test('derives disabled, active, partial, and incompatible overall states', () => {
    expect(computePluginOverallStatus(false, 'disabled', 'disabled')).toBe('disabled');
    expect(computePluginOverallStatus(true, 'active', 'compatible')).toBe('active');
    expect(computePluginOverallStatus(true, 'active', 'warning')).toBe('active');
    expect(computePluginOverallStatus(true, 'active', 'not-provided')).toBe('active');
    expect(computePluginOverallStatus(true, 'not-provided', 'compatible')).toBe('active');
    expect(computePluginOverallStatus(true, 'active', 'compatible', true)).toBe('partial');
    expect(computePluginOverallStatus(true, 'active', 'incompatible')).toBe('partial');
    expect(computePluginOverallStatus(true, 'failed', 'compatible')).toBe('partial');
    expect(computePluginOverallStatus(true, 'incompatible', 'incompatible')).toBe('incompatible');
    expect(computePluginOverallStatus(true, 'failed', 'not-provided')).toBe('incompatible');
  });
});
