#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { BUILTIN_UPSTREAM_VENDORS, buildPluginArchive } from './builder.ts';
import { checkPluginArchive } from './checker.ts';
import { formatBuildSummary, runCliCore, type CliStreams, type ExtraCliCommand } from './cli-core.ts';
import { syncHostCompatFile } from './host-compat-gen.ts';
import { packSdkDistribution } from './pack-sdk.ts';

export type { CliStreams } from './cli-core.ts';

const REPO_EXTRA_COMMANDS: Readonly<Record<string, ExtraCliCommand>> = {
  build: {
    usageLine: 'floway-plugin build [--builtin <vendor|all>] [--config <path>] [--out <dir>]',
    run: async (args, streams) => {
      const parsed = parseArgs({
        args: [...args],
        allowPositionals: false,
        options: {
          builtin: { type: 'string' },
          config: { type: 'string' },
          out: { type: 'string' },
        },
      });
      if (parsed.values.builtin === 'all') {
        for (const vendor of BUILTIN_UPSTREAM_VENDORS) {
          const built = await buildPluginArchive({
            builtin: vendor,
            ...(parsed.values.out !== undefined ? { outDir: parsed.values.out } : {}),
          });
          streams.stdout(formatBuildSummary(built));
        }
        return 0;
      }
      const built = await buildPluginArchive({
        ...(parsed.values.builtin !== undefined ? { builtin: parsed.values.builtin } : {}),
        ...(parsed.values.config !== undefined ? { configPath: parsed.values.config } : {}),
        ...(parsed.values.out !== undefined ? { outDir: parsed.values.out } : {}),
      });
      streams.stdout(formatBuildSummary(built));
      return 0;
    },
  },
  'generate-host-compat': {
    usageLine: 'floway-plugin generate-host-compat [--check] [--out <path>]',
    run: (args, streams) => {
      const parsed = parseArgs({
        args: [...args],
        allowPositionals: false,
        options: {
          check: { type: 'boolean', default: false },
          out: { type: 'string' },
        },
      });
      const result = syncHostCompatFile({
        check: parsed.values.check,
        ...(parsed.values.out !== undefined ? { outputPath: parsed.values.out } : {}),
      });
      if (parsed.values.check) {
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
      streams.stdout(
        `${result.wrote ? 'Updated' : 'Already up to date:'} ${result.outputPath} `
        + `(${result.packageCount} packages, ${result.symbolCount} symbols).`,
      );
      return 0;
    },
  },
  'pack-sdk': {
    usageLine: 'floway-plugin pack-sdk [--out <dir>] [--commit <sha>]',
    run: async (args, streams) => {
      const parsed = parseArgs({
        args: [...args],
        allowPositionals: false,
        options: {
          out: { type: 'string' },
          commit: { type: 'string' },
        },
      });
      const result = await packSdkDistribution({
        ...(parsed.values.out !== undefined ? { outDir: parsed.values.out } : {}),
        ...(parsed.values.commit !== undefined ? { commit: parsed.values.commit } : {}),
      });
      streams.stdout(
        `Packed @floway-dev/plugin-sdk@${result.meta.version} -> ${result.tarballPath} `
        + `(${result.meta.sizeBytes} bytes, ${result.entryCount} entries, sha256=${result.meta.sha256.slice(0, 12)}, ${result.durationMs}ms)`,
      );
      return 0;
    },
  },
};

export const runCli = (
  argv: readonly string[],
  streams?: CliStreams,
): Promise<number> =>
  runCliCore(argv, {
    checkArchive: checkPluginArchive,
    extraCommands: REPO_EXTRA_COMMANDS,
    usageFooterLines: ['Built-in upstream vendors:', `  ${BUILTIN_UPSTREAM_VENDORS.join(', ')}`],
    ...(streams !== undefined ? { streams } : {}),
  });

const isDirectExecution = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
};

if (isDirectExecution()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
