import { isInternalHostModule } from './host-import.ts';
import type { PluginManifest } from './manifest.ts';
import type { PluginDiagnosticItem, PluginSide } from './report.ts';

export type PluginCompatInput = Pick<PluginManifest, 'hostCompat' | 'internalHostModules'>;

export interface HostCompatTable {
  readonly hostContractEpoch: number;
  readonly packages: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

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
