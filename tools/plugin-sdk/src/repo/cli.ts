import './register-host-compat.ts';

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  booleanOption,
  checkCommand,
  formatBuildSummary,
  initCommand,
  runCliWithCommands,
  stringOption,
  updateSdkCommand,
  uploadCommand,
  type CliCommandSpec,
  type CliStreams,
} from '../sdk/cli-commands.ts';

const repoBuildCommand: CliCommandSpec = {
  name: 'build',
  summary: 'Build a .flwplg archive from floway.plugin.ts or a built-in upstream',
  usage: 'build [--builtin <vendor|all> | --config <path>] [--out <dir>]',
  maxPositionals: 0,
  mutuallyExclusive: [['builtin', 'config']],
  options: {
    builtin: {
      type: 'string',
      argLabel: 'vendor|all',
      description: 'Build one or all built-in upstreams discovered under upstreams/*',
    },
    config: {
      type: 'string',
      argLabel: 'path',
      description: 'Path to floway.plugin.ts (default: ./floway.plugin.ts)',
    },
    out: {
      type: 'string',
      argLabel: 'dir',
      description: 'Output directory for the .flwplg archive(s)',
    },
  },
  async run({ values, streams }) {
    const builtin = stringOption(values, 'builtin');
    const outDir = stringOption(values, 'out');

    if (builtin !== undefined) {
      const { buildBuiltinPluginArchive, discoverBuiltinUpstreamVendors } = await import('./builtin-builder.ts');
      const vendors = builtin === 'all' ? discoverBuiltinUpstreamVendors() : [builtin];
      for (const vendor of vendors) {
        const built = await buildBuiltinPluginArchive(vendor, {
          ...(outDir !== undefined ? { outDir } : {}),
        });
        streams.stdout(formatBuildSummary(built));
      }
      return 0;
    }

    const { buildPluginArchive } = await import('../sdk/builder.ts');
    const configPath = stringOption(values, 'config');
    const built = await buildPluginArchive({
      ...(configPath !== undefined ? { configPath } : {}),
      ...(outDir !== undefined ? { outDir } : {}),
    });
    streams.stdout(formatBuildSummary(built));
    return 0;
  },
};

const generateHostCompatCommand: CliCommandSpec = {
  name: 'generate-host-compat',
  summary: 'Regenerate or check gateway/plugins/shared/src/host-compat.generated.ts',
  usage: 'generate-host-compat [--check] [--out <path>]',
  maxPositionals: 0,
  options: {
    check: {
      type: 'boolean',
      default: false,
      description: 'Exit non-zero if host-compat.generated.ts is out of date',
    },
    out: {
      type: 'string',
      argLabel: 'path',
      description: 'Override target file path (default: gateway/plugins/shared/src/host-compat.generated.ts)',
    },
  },
  async run({ values, streams }) {
    const { checkHostCompatFile, writeHostCompatFile } = await import('./host-compat-gen.ts');
    const out = stringOption(values, 'out');
    const options = out !== undefined ? { outputPath: out } : {};

    if (booleanOption(values, 'check')) {
      const result = checkHostCompatFile(options);
      if (result.upToDate) {
        streams.stdout(
          `host-compat.generated.ts is up to date (${result.packageCount} packages, ${result.symbolCount} symbols).`,
        );
        return 0;
      }
      streams.stderr(
        `host-compat.generated.ts is out of date (${result.outputPath}).\n${result.diffSummary}`,
      );
      return 1;
    }

    const result = writeHostCompatFile(options);
    streams.stdout(
      `${result.wrote ? 'Updated' : 'Already up to date:'} ${result.outputPath} `
      + `(${result.packageCount} packages, ${result.symbolCount} symbols).`,
    );
    return 0;
  },
};

const packSdkCommand: CliCommandSpec = {
  name: 'pack-sdk',
  summary: 'Package the self-hosted @floway-dev/plugin-sdk distribution bundle',
  usage: 'pack-sdk [--out <dir>] [--commit <sha>]',
  maxPositionals: 0,
  options: {
    out: {
      type: 'string',
      argLabel: 'dir',
      description: 'Output directory (default: web/app/dist/client/api/plugins/sdk)',
    },
    commit: {
      type: 'string',
      argLabel: 'sha',
      description: 'Override commit SHA stamped into meta.json and tarball filename',
    },
  },
  async run({ values, streams }) {
    const { packSdkDistribution } = await import('./pack-sdk.ts');
    const outDir = stringOption(values, 'out');
    const commit = stringOption(values, 'commit');
    const result = await packSdkDistribution({
      ...(outDir !== undefined ? { outDir } : {}),
      ...(commit !== undefined ? { commit } : {}),
    });
    streams.stdout(
      `Packed @floway-dev/plugin-sdk@${result.meta.version} -> ${result.tarballPath} `
      + `(${result.meta.sizeBytes} bytes, ${result.entryCount} files, sha256=${result.meta.sha256.slice(0, 12)}, ${result.durationMs}ms)`,
    );
    return 0;
  },
};

const REPO_CLI_COMMANDS: readonly CliCommandSpec[] = [
  initCommand,
  repoBuildCommand,
  checkCommand,
  updateSdkCommand,
  uploadCommand,
  generateHostCompatCommand,
  packSdkCommand,
];

export const runCli = async (
  argv: readonly string[],
  streams?: CliStreams,
): Promise<number> =>
  await runCliWithCommands(
    argv,
    REPO_CLI_COMMANDS,
    { title: 'Floway Plugin SDK CLI', binName: 'floway-plugin' },
    streams,
  );

const safeRealpath = (filePath: string): string => {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
};

const isDirectExecution = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  return safeRealpath(entry) === safeRealpath(fileURLToPath(import.meta.url));
};

if (isDirectExecution()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
