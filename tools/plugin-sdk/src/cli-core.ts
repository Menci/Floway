import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { buildPluginArchive, type BuildPluginResult } from './builder.ts';
import type { PluginArchiveCheckResult } from './checker-core.ts';
import { formatHostCompatDiff } from './compat-diff.ts';
import { initPluginProject } from './init.ts';
import { updatePluginSdk } from './update-sdk.ts';
import { uploadPluginArchive } from './upload.ts';

export interface CliStreams {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const DEFAULT_CLI_STREAMS: CliStreams = {
  stdout: line => process.stdout.write(`${line}\n`),
  stderr: line => process.stderr.write(`${line}\n`),
};

export interface ExtraCliCommand {
  readonly usageLine: string;
  readonly run: (args: readonly string[], streams: CliStreams) => Promise<number> | number;
}

export interface RunCliOptions {
  readonly checkArchive: (bytes: Uint8Array) => PluginArchiveCheckResult;
  readonly extraCommands?: Readonly<Record<string, ExtraCliCommand>>;
  readonly usageFooterLines?: readonly string[];
  readonly streams?: CliStreams;
}

export const formatBuildSummary = (built: BuildPluginResult): string =>
  `Built ${built.manifest.id}@${built.manifest.version} -> ${built.archivePath} `
  + `(${built.archiveBytes.length} bytes, ${built.files.length} files, ${built.durationMs}ms)`;

const buildUsageText = (options: RunCliOptions): string => {
  const extraCommands = options.extraCommands ?? {};
  const lines = [
    'Floway Plugin SDK CLI',
    '',
    'Usage:',
    '  floway-plugin init <dir> [--id <id>] [--name <name>] [--version <version>] [--kind <kind>] [--display-name <name>] [--sdk-tarball <path>] [--force]',
    `  ${extraCommands.build?.usageLine ?? 'floway-plugin build [--config <path>] [--out <dir>]'}`,
    '  floway-plugin check <file.flwplg>',
    '  floway-plugin update-sdk [--url <url>] [--admin-key <key>] [--force] [--skip-typecheck]',
    '  floway-plugin upload [file.flwplg] [--dry-run] [--upgrade] [--id <pluginId>] [--url <url>] [--admin-key <key>]',
  ];

  for (const [name, command] of Object.entries(extraCommands)) {
    if (name === 'build') continue;
    lines.push(`  ${command.usageLine}`);
  }

  if (options.usageFooterLines && options.usageFooterLines.length > 0) {
    lines.push('', ...options.usageFooterLines);
  }

  return lines.join('\n');
};

export const runCliCore = async (
  argv: readonly string[],
  options: RunCliOptions,
): Promise<number> => {
  const streams = options.streams ?? DEFAULT_CLI_STREAMS;
  const usage = buildUsageText(options);
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    streams.stdout(usage);
    return 0;
  }

  try {
    const extra = options.extraCommands?.[command];
    if (extra !== undefined) {
      return await extra.run(rest, streams);
    }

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
          'sdk-tarball': { type: 'string' },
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
        ...(parsed.values['sdk-tarball'] !== undefined ? { sdkTarball: parsed.values['sdk-tarball'] } : {}),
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
          config: { type: 'string' },
          out: { type: 'string' },
        },
      });
      const built = await buildPluginArchive({
        ...(parsed.values.config !== undefined ? { configPath: parsed.values.config } : {}),
        ...(parsed.values.out !== undefined ? { outDir: parsed.values.out } : {}),
      });
      streams.stdout(formatBuildSummary(built));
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
      const result = options.checkArchive(bytes);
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

    case 'update-sdk': {
      const parsed = parseArgs({
        args: [...rest],
        allowPositionals: false,
        options: {
          url: { type: 'string' },
          'admin-key': { type: 'string' },
          force: { type: 'boolean', default: false },
          'skip-typecheck': { type: 'boolean', default: false },
        },
      });
      const result = await updatePluginSdk({
        ...(parsed.values.url !== undefined ? { url: parsed.values.url } : {}),
        ...(parsed.values['admin-key'] !== undefined ? { adminKey: parsed.values['admin-key'] } : {}),
        force: parsed.values.force,
        skipTypecheck: parsed.values['skip-typecheck'],
      });

      if (result.upToDate) {
        streams.stdout(
          `SDK is already up to date (${result.meta.version}, ${result.meta.filename}).`,
        );
        return 0;
      }

      streams.stdout(
        `Updated @floway-dev/plugin-sdk -> ${result.meta.version} (${result.packageSpec}, epoch ${result.meta.hostContractEpoch})`,
      );
      if (result.skillUpdated) {
        streams.stdout('Refreshed .agents/skills/floway-plugin/SKILL.md');
      }
      if (result.compatDiff !== null) {
        streams.stdout(formatHostCompatDiff(result.compatDiff));
      }
      if (result.typecheckRan) {
        if (result.typecheckOk) {
          streams.stdout('Typecheck passed (`tsc --noEmit`).');
        } else {
          streams.stderr(`Typecheck failed (\`tsc --noEmit\`):\n${result.typecheckOutput}`);
        }
      }
      return result.ok ? 0 : 1;
    }

    case 'upload': {
      const parsed = parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {
          'dry-run': { type: 'boolean', default: false },
          upgrade: { type: 'boolean', default: false },
          id: { type: 'string' },
          url: { type: 'string' },
          'admin-key': { type: 'string' },
        },
      });
      const archivePath = parsed.positionals[0];
      const result = await uploadPluginArchive({
        ...(archivePath !== undefined ? { archivePath } : {}),
        dryRun: parsed.values['dry-run'],
        upgrade: parsed.values.upgrade,
        ...(parsed.values.id !== undefined ? { pluginId: parsed.values.id } : {}),
        ...(parsed.values.url !== undefined ? { url: parsed.values.url } : {}),
        ...(parsed.values['admin-key'] !== undefined ? { adminKey: parsed.values['admin-key'] } : {}),
      });

      if (result.report !== null) {
        const action = parsed.values['dry-run']
          ? 'Validated'
          : parsed.values.upgrade
            ? 'Upgraded'
            : 'Installed';
        streams.stdout(
          `${action} ${result.report.id}@${result.report.version} `
          + `(status=${result.report.status}, server=${result.report.serverStatus}, web=${result.report.webStatus})`,
        );
      } else if (result.error !== null) {
        streams.stderr(`Upload failed (HTTP ${result.statusCode}): ${result.error}`);
      }

      for (const diag of result.diagnostics) {
        streams.stderr(`  [${diag.severity.toUpperCase()}][${diag.side}][${diag.code}] ${diag.message}`);
      }
      for (const ref of result.inUse) {
        streams.stderr(`  [IN-USE] ${ref.upstreamName} (${ref.upstreamId}, kind=${ref.upstreamKind})`);
      }

      return result.ok ? 0 : 1;
    }

    default:
      streams.stderr(`Unknown command "${command}".\n\n${usage}`);
      return 1;
    }
  } catch (error) {
    streams.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
};
