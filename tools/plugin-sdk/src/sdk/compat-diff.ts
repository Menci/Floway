import {
  getHostModuleLevel,
  type HostCompatTable,
} from '@floway-dev/gateway-plugins-shared';

export interface HostCompatSymbolRef {
  readonly packageName: string;
  readonly symbolName: string;
}

export interface HostCompatSymbolChange extends HostCompatSymbolRef {
  readonly previousHash: string;
  readonly nextHash: string;
}

export interface HostCompatDiff {
  readonly epochChanged: { readonly from: number; readonly to: number } | null;
  readonly removedPackages: readonly string[];
  readonly addedPackages: readonly string[];
  readonly removedSymbols: readonly HostCompatSymbolRef[];
  readonly changedSymbols: readonly HostCompatSymbolChange[];
  readonly addedSymbols: readonly HostCompatSymbolRef[];
  readonly hasAnyChanges: boolean;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseHostCompatTable = (raw: unknown, sourceLabel = 'host-compat.json'): HostCompatTable => {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${sourceLabel}: expected a JSON object.`);
  }
  const { hostContractEpoch, packages } = raw;
  if (typeof hostContractEpoch !== 'number' || !Number.isInteger(hostContractEpoch) || hostContractEpoch <= 0) {
    throw new Error(`Invalid ${sourceLabel}: "hostContractEpoch" must be a positive integer.`);
  }
  if (!isPlainObject(packages)) {
    throw new Error(`Invalid ${sourceLabel}: "packages" must be an object mapping specifiers to symbol hashes.`);
  }

  const normalizedPackages: Record<string, Record<string, string>> = {};
  for (const [packageName, rawSymbols] of Object.entries(packages)) {
    if (packageName.length === 0 || !isPlainObject(rawSymbols)) {
      throw new Error(`Invalid ${sourceLabel}: package entry "${packageName}" must be a symbol-to-hash object.`);
    }
    const normalizedSymbols: Record<string, string> = {};
    for (const [symbolName, rawHash] of Object.entries(rawSymbols)) {
      if (symbolName.length === 0 || typeof rawHash !== 'string' || rawHash.length === 0) {
        throw new Error(
          `Invalid ${sourceLabel}: symbol "${packageName}#${symbolName}" must map to a non-empty hash string.`,
        );
      }
      normalizedSymbols[symbolName] = rawHash;
    }
    normalizedPackages[packageName] = normalizedSymbols;
  }

  return {
    hostContractEpoch,
    packages: normalizedPackages,
  };
};

export const diffHostCompatTables = (
  previous: HostCompatTable,
  next: HostCompatTable,
): HostCompatDiff => {
  const epochChanged = previous.hostContractEpoch !== next.hostContractEpoch
    ? { from: previous.hostContractEpoch, to: next.hostContractEpoch }
    : null;

  const prevPackages = Object.keys(previous.packages).sort();
  const nextPackages = Object.keys(next.packages).sort();
  const prevPkgSet = new Set(prevPackages);
  const nextPkgSet = new Set(nextPackages);

  const removedPackages = prevPackages.filter(pkg => !nextPkgSet.has(pkg));
  const addedPackages = nextPackages.filter(pkg => !prevPkgSet.has(pkg));

  const removedSymbols: HostCompatSymbolRef[] = [];
  const changedSymbols: HostCompatSymbolChange[] = [];
  const addedSymbols: HostCompatSymbolRef[] = [];

  for (const packageName of prevPackages) {
    if (!nextPkgSet.has(packageName)) continue;
    const prevSyms = previous.packages[packageName]!;
    const nextSyms = next.packages[packageName]!;
    const prevNames = Object.keys(prevSyms).sort();
    const nextNames = Object.keys(nextSyms).sort();

    for (const symbolName of prevNames) {
      if (symbolName === '*') continue;
      if (!Object.hasOwn(nextSyms, symbolName)) {
        removedSymbols.push({ packageName, symbolName });
      } else if (prevSyms[symbolName] !== nextSyms[symbolName]) {
        changedSymbols.push({
          packageName,
          symbolName,
          previousHash: prevSyms[symbolName]!,
          nextHash: nextSyms[symbolName]!,
        });
      }
    }

    for (const symbolName of nextNames) {
      if (symbolName === '*') continue;
      if (!Object.hasOwn(prevSyms, symbolName)) {
        addedSymbols.push({ packageName, symbolName });
      }
    }
  }

  const hasAnyChanges = epochChanged !== null
    || removedPackages.length > 0
    || addedPackages.length > 0
    || removedSymbols.length > 0
    || changedSymbols.length > 0
    || addedSymbols.length > 0;

  return {
    epochChanged,
    removedPackages,
    addedPackages,
    removedSymbols,
    changedSymbols,
    addedSymbols,
    hasAnyChanges,
  };
};

const formatPackageLevelTag = (packageName: string): string => {
  const level = getHostModuleLevel('server', packageName) ?? getHostModuleLevel('web', packageName);
  return level !== null ? `[${level}] ` : '';
};

export const formatHostCompatDiff = (diff: HostCompatDiff): string => {
  if (!diff.hasAnyChanges) {
    return 'Host ABI diff: no symbol or contract changes.';
  }

  const lines: string[] = ['Host ABI diff:'];
  if (diff.epochChanged !== null) {
    lines.push(`  [BREAKING] Host contract epoch changed: ${diff.epochChanged.from} -> ${diff.epochChanged.to}`);
  }
  for (const pkg of diff.removedPackages) {
    lines.push(`  [BREAKING] ${formatPackageLevelTag(pkg)}Removed host package: ${pkg}`);
  }
  for (const item of diff.removedSymbols) {
    lines.push(`  [BREAKING] ${formatPackageLevelTag(item.packageName)}Removed symbol: ${item.packageName}#${item.symbolName}`);
  }
  for (const item of diff.changedSymbols) {
    lines.push(
      `  [CHANGED]  ${formatPackageLevelTag(item.packageName)}Signature changed: ${item.packageName}#${item.symbolName} (${item.previousHash} -> ${item.nextHash})`,
    );
  }
  for (const pkg of diff.addedPackages) {
    lines.push(`  [ADDED]    ${formatPackageLevelTag(pkg)}Host package: ${pkg}`);
  }
  for (const item of diff.addedSymbols) {
    lines.push(`  [ADDED]    ${formatPackageLevelTag(item.packageName)}Symbol: ${item.packageName}#${item.symbolName}`);
  }
  return lines.join('\n');
};
