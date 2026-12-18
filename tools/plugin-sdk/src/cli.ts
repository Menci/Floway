#!/usr/bin/env node
// Core Floway plugin architecture invariant:
// Plugins ALWAYS adapt to the host; the host may freely break plugin
// compatibility at any time without backwards-compatibility shims.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { BUILTIN_UPSTREAM_VENDORS, buildPluginArchive } from './builder.ts';
import { checkPluginArchive } from './checker.ts';
import { syncHostCompatFile } from './host-compat-gen.ts';
import { initPluginProject } from './init.ts';

const USAGE = `Floway Plugin SDK CLI

Usage:
  floway-plugin init <dir> [--id <id>] [--name <name>] [--kind <kind>] [--display-name <name>] [--force]
  floway-plugin build [--builtin <vendor|all>] [--config <path>] [--out <dir>]
  floway-plugin check <file.flwplg>
  floway-plugin generate-host-compat [--check] [--out <path>]

Built-in upstream vendors:
  ${BUILTIN_UPSTREAM_VENDORS.join(', ')}
`;

export interface CliStreams {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const DEFAULT_STREAMS: CliStreams = {
  stdout: line => process.stdout.write(`${line}\n`),
  stderr: line => process.stderr.write(`${line}\n`),
};

export const runCli = async (
  argv: readonly string[],
  streams: CliStreams = DEFAULT_STREAMS,
): Promise<number> => {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    streams.stdout(USAGE.trimEnd());
    return 0;
  }

  try {
    switch (command) {
    case 'init': {
      const parsed = parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {
          id: { type: 'string' },
          name: { type: 'string' },
          version: { type: 'string' },
          kind: { type: 'string' },
          'display-name': { type: 'string' },
          force: { type: 'boolean', default: false },
        },
      });
      const dir = parsed.positionals[0];
      if (!dir) {
        streams.stderr('Missing target directory: floway-plugin init <dir>');
        return 1;
      }
      const result = initPluginProject(dir, {
        ...(parsed.values.id !== undefined ? { id: parsed.values.id } : {}),
        ...(parsed.values.name !== undefined ? { name: parsed.values.name } : {}),
        ...(parsed.values.version !== undefined ? { version: parsed.values.version } : {}),
        ...(parsed.values.kind !== undefined ? { kind: parsed.values.kind } : {}),
        ...(parsed.values['display-name'] !== undefined ? { displayName: parsed.values['display-name'] } : {}),
        force: parsed.values.force,
      });
      streams.stdout(`Initialized Floway plugin "${result.pluginId}" in ${result.targetDir}`);
      for (const file of result.createdFiles) {
        streams.stdout(`  + ${file}`);
      }
      return 0;
    }

    case 'build': {
      const parsed = parseArgs({
        args: [...rest],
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
          streams.stdout(
            `Built ${built.manifest.id}@${built.manifest.version} -> ${built.archivePath} `
            + `(${built.archiveBytes.length} bytes, ${built.files.length} files, ${built.durationMs}ms)`,
          );
        }
        return 0;
      }
      const built = await buildPluginArchive({
        ...(parsed.values.builtin !== undefined ? { builtin: parsed.values.builtin } : {}),
        ...(parsed.values.config !== undefined ? { configPath: parsed.values.config } : {}),
        ...(parsed.values.out !== undefined ? { outDir: parsed.values.out } : {}),
      });
      streams.stdout(
        `Built ${built.manifest.id}@${built.manifest.version} -> ${built.archivePath} `
        + `(${built.archiveBytes.length} bytes, ${built.files.length} files, ${built.durationMs}ms)`,
      );
      return 0;
    }

    case 'check': {
      const parsed = parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {},
      });
      const archivePath = parsed.positionals[0];
      if (!archivePath) {
        streams.stderr('Missing archive path: floway-plugin check <file.flwplg>');
        return 1;
      }
      const bytes = new Uint8Array(readFileSync(resolve(archivePath)));
      const result = checkPluginArchive(bytes);
      if (result.manifest) {
        streams.stdout(
          `Checked ${result.manifest.id}@${result.manifest.version} (${result.files.length} files, `
          + `${result.diagnostics.length} diagnostics, ${result.errors.length} errors)`,
        );
      }
      for (const diag of result.diagnostics) {
        streams.stderr(`  [${diag.severity.toUpperCase()}][${diag.side}][${diag.code}] ${diag.message}`);
      }
      for (const err of result.errors) {
        if (!result.diagnostics.some(d => d.message === err)) {
          streams.stderr(`  [ERROR] ${err}`);
        }
      }
      return result.ok ? 0 : 1;
    }

    case 'generate-host-compat': {
      const parsed = parseArgs({
        args: [...rest],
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
    }

    default:
      streams.stderr(`Unknown command "${command}".\n\n${USAGE.trimEnd()}`);
      return 1;
    }
  } catch (error) {
    streams.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
};

const isDirectExecution = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
};

if (isDirectExecution()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
