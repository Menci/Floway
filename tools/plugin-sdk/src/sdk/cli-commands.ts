import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

import type { BuildPluginResult } from './builder.ts';
import { resolveSdkPackageRoot } from './sdk-root.ts';

const SDK_PACKAGE_JSON_PATH = resolve(resolveSdkPackageRoot(), 'package.json');

export interface CliStreams {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

export interface CliOptionSpec {
  readonly type: 'string' | 'boolean';
  readonly short?: string;
  readonly default?: string | boolean;
  readonly argLabel?: string;
  readonly description: string;
}

export interface CliCommandContext {
  readonly values: Readonly<Record<string, string | boolean | undefined>>;
  readonly positionals: readonly string[];
  readonly streams: CliStreams;
}

export interface CliCommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly options: Readonly<Record<string, CliOptionSpec>>;
  readonly minPositionals?: number;
  readonly maxPositionals?: number;
  readonly positionalLabel?: string;
  readonly mutuallyExclusive?: readonly (readonly [string, string])[];
  readonly notes?: readonly string[];
  readonly run: (ctx: CliCommandContext) => Promise<number> | number;
}

export interface CliRunnerMeta {
  readonly title: string;
  readonly binName: string;
}

const DEFAULT_STREAMS: CliStreams = {
  stdout: line => process.stdout.write(`${line}\n`),
  stderr: line => process.stderr.write(`${line}\n`),
};

const readSdkVersion = (): string => {
  const pkg = JSON.parse(readFileSync(SDK_PACKAGE_JSON_PATH, 'utf8')) as { readonly version?: unknown };
  return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
};

const formatOptionFlag = (name: string, spec: CliOptionSpec): string => {
  const shortPrefix = spec.short !== undefined ? `-${spec.short}, ` : '';
  const argSuffix = spec.type === 'string' ? ` <${spec.argLabel ?? 'value'}>` : '';
  return `${shortPrefix}--${name}${argSuffix}`;
};

const formatTopLevelUsage = (
  commands: readonly CliCommandSpec[],
  meta: CliRunnerMeta,
): string => {
  const lines: string[] = [
    meta.title,
    '',
    'Usage:',
    `  ${meta.binName} <command> [options]`,
    `  ${meta.binName} help [command]`,
    `  ${meta.binName} --version`,
    '',
    'Commands:',
  ];

  const padWidth = Math.max(...commands.map(cmd => cmd.name.length), 4) + 2;
  for (const cmd of commands) {
    lines.push(`  ${cmd.name.padEnd(padWidth)}${cmd.summary}`);
  }
  lines.push('');
  lines.push(`Run "${meta.binName} <command> --help" for command-specific options.`);
  return lines.join('\n');
};

const formatCommandHelp = (command: CliCommandSpec, meta: CliRunnerMeta): string => {
  const lines: string[] = [
    command.summary,
    '',
    'Usage:',
    `  ${meta.binName} ${command.usage}`,
    '',
    'Options:',
  ];

  const optionEntries: Array<readonly [string, string]> = Object.entries(command.options).map(
    ([name, spec]) => [formatOptionFlag(name, spec), spec.description] as const,
  );
  optionEntries.push(['-h, --help', 'Show help for this command']);

  const padWidth = Math.max(...optionEntries.map(([flag]) => flag.length)) + 2;
  for (const [flag, desc] of optionEntries) {
    lines.push(`  ${flag.padEnd(padWidth)}${desc}`);
  }

  if (command.notes !== undefined && command.notes.length > 0) {
    lines.push('');
    for (const note of command.notes) {
      lines.push(note);
    }
  }

  return lines.join('\n');
};

const hasHelpFlagBeforeSeparator = (args: readonly string[]): boolean => {
  for (const token of args) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
};

const toParseArgsOptions = (
  options: Readonly<Record<string, CliOptionSpec>>,
): ParseArgsOptionsConfig => {
  const config: ParseArgsOptionsConfig = {};
  for (const [name, spec] of Object.entries(options)) {
    config[name] = {
      type: spec.type,
      ...(spec.short !== undefined ? { short: spec.short } : {}),
      ...(spec.default !== undefined ? { default: spec.default } : {}),
    };
  }
  return config;
};

const isOptionProvided = (
  value: string | boolean | undefined,
  spec: CliOptionSpec | undefined,
): boolean => {
  if (spec === undefined) return false;
  if (spec.type === 'boolean') return value === true;
  return value !== undefined;
};

const extractScalarOptionValues = (
  rawValues: Readonly<Record<string, string | boolean | readonly (string | boolean)[] | undefined>>,
): Record<string, string | boolean | undefined> => {
  const result: Record<string, string | boolean | undefined> = {};
  for (const [key, value] of Object.entries(rawValues)) {
    if (typeof value === 'string' || typeof value === 'boolean' || value === undefined) {
      result[key] = value;
    }
  }
  return result;
};

export const formatBuildSummary = (built: BuildPluginResult): string =>
  `Built ${built.manifest.id}@${built.manifest.version} -> ${built.archivePath} `
  + `(${built.archiveBytes.length} bytes, ${built.files.length} files, ${built.durationMs}ms)`;

export const stringOption = (
  values: Readonly<Record<string, string | boolean | undefined>>,
  key: string,
): string | undefined => {
  const value = values[key];
  return typeof value === 'string' ? value : undefined;
};

export const booleanOption = (
  values: Readonly<Record<string, string | boolean | undefined>>,
  key: string,
): boolean => values[key] === true;

export const initCommand: CliCommandSpec = {
  name: 'init',
  summary: 'Scaffold a new Floway upstream plugin workspace',
  usage: 'init <dir> [options]',
  minPositionals: 1,
  maxPositionals: 1,
  positionalLabel: '<dir>',
  options: {
    id: { type: 'string', argLabel: 'id', description: 'Plugin identifier (e.g. acme.my-upstream)' },
    name: { type: 'string', argLabel: 'name', description: 'Human-readable plugin name' },
    version: { type: 'string', argLabel: 'version', description: 'Initial plugin version (default: 0.1.0)' },
    kind: { type: 'string', argLabel: 'kind', description: 'Contributed upstream kind slug' },
    'display-name': { type: 'string', argLabel: 'name', description: 'Contributed upstream display name' },
    url: { type: 'string', argLabel: 'url', description: 'Seed FLOWAY_URL in newly created .env' },
    'sdk-tarball': { type: 'string', argLabel: 'path|spec', description: 'Path or dependency specifier for @floway-dev/plugin-sdk' },
    force: { type: 'boolean', default: false, description: 'Overwrite existing template files (preserves .env)' },
  },
  async run({ values, positionals, streams }) {
    const { initPluginProject } = await import('./init.ts');
    const dir = positionals[0]!;
    const id = stringOption(values, 'id');
    const name = stringOption(values, 'name');
    const version = stringOption(values, 'version');
    const kind = stringOption(values, 'kind');
    const displayName = stringOption(values, 'display-name');
    const url = stringOption(values, 'url');
    const sdkTarball = stringOption(values, 'sdk-tarball');

    const result = initPluginProject(dir, {
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(sdkTarball !== undefined ? { sdkTarball } : {}),
      force: booleanOption(values, 'force'),
    });

    streams.stdout(`Initialized Floway plugin "${result.pluginId}" in ${result.targetDir}`);
    for (const file of result.createdFiles) {
      streams.stdout(`  + ${file}`);
    }
    return 0;
  },
};

export const buildCommand: CliCommandSpec = {
  name: 'build',
  summary: 'Build a .flwplg archive from floway.plugin.ts',
  usage: 'build [--config <path>] [--out <dir>]',
  maxPositionals: 0,
  options: {
    config: { type: 'string', argLabel: 'path', description: 'Path to floway.plugin.ts (default: ./floway.plugin.ts)' },
    out: { type: 'string', argLabel: 'dir', description: 'Output directory for the .flwplg archive' },
  },
  async run({ values, streams }) {
    const { buildPluginArchive } = await import('./builder.ts');
    const configPath = stringOption(values, 'config');
    const outDir = stringOption(values, 'out');
    const built = await buildPluginArchive({
      ...(configPath !== undefined ? { configPath } : {}),
      ...(outDir !== undefined ? { outDir } : {}),
    });
    streams.stdout(formatBuildSummary(built));
    return 0;
  },
};

export const checkCommand: CliCommandSpec = {
  name: 'check',
  summary: 'Validate a compiled .flwplg archive against the host ABI table',
  usage: 'check [file.flwplg]',
  minPositionals: 0,
  maxPositionals: 1,
  positionalLabel: '[file.flwplg]',
  options: {},
  notes: [
    'When [file.flwplg] is omitted, auto-discovers a single .flwplg archive in ./dist.',
  ],
  async run({ positionals, streams }) {
    const { checkPluginArchive, discoverSinglePluginArchive } = await import('./checker.ts');
    const archivePath = positionals[0] !== undefined
      ? resolve(positionals[0])
      : discoverSinglePluginArchive();
    const bytes = new Uint8Array(readFileSync(archivePath));
    const result = await checkPluginArchive(bytes);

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
  },
};

export const updateSdkCommand: CliCommandSpec = {
  name: 'update-sdk',
  summary: 'Sync @floway-dev/plugin-sdk from a running Floway server',
  usage: 'update-sdk [--url <url>] [--force] [--skip-typecheck]',
  maxPositionals: 0,
  options: {
    url: { type: 'string', argLabel: 'url', description: 'Override FLOWAY_URL from environment or .env' },
    force: { type: 'boolean', default: false, description: 'Re-download and reinstall even when already up to date' },
    'skip-typecheck': { type: 'boolean', default: false, description: 'Skip running `pnpm exec tsc --noEmit` after update' },
  },
  async run({ values, streams }) {
    const [{ updatePluginSdk }, { formatHostCompatDiff }] = await Promise.all([
      import('./update-sdk.ts'),
      import('./compat-diff.ts'),
    ]);
    const url = stringOption(values, 'url');
    const result = await updatePluginSdk({
      ...(url !== undefined ? { url } : {}),
      force: booleanOption(values, 'force'),
      skipTypecheck: booleanOption(values, 'skip-typecheck'),
    });

    if (result.upToDate) {
      streams.stdout(
        `@floway-dev/plugin-sdk is already up to date (${result.meta.version}, ${result.meta.filename}).`,
      );
      return 0;
    }

    streams.stdout(
      `Updated @floway-dev/plugin-sdk -> ${result.meta.version} (${result.packageSpec}, epoch ${result.meta.hostContractEpoch})`,
    );
    if (result.compatDiff !== null) {
      streams.stdout(formatHostCompatDiff(result.compatDiff));
    }
    if (result.skillUpdated) {
      streams.stdout('Refreshed .agents/skills/floway-plugin/SKILL.md');
    }
    if (result.typecheckRan) {
      if (result.typecheckOk) {
        streams.stdout('Typecheck passed (tsc --noEmit).');
      } else {
        streams.stderr('Typecheck failed after SDK update (tsc --noEmit):');
        if (result.typecheckOutput.length > 0) {
          streams.stderr(result.typecheckOutput);
        }
      }
    }
    return result.ok ? 0 : 1;
  },
};

export const uploadCommand: CliCommandSpec = {
  name: 'upload',
  summary: 'Validate, install, or update a compiled .flwplg archive on Floway',
  usage: 'upload [file.flwplg] [--dry-run] [--url <url>] [--admin-key <key>]',
  minPositionals: 0,
  maxPositionals: 1,
  positionalLabel: '[file.flwplg]',
  options: {
    'dry-run': { type: 'boolean', default: false, description: 'Validate archive on server without installing or updating' },
    url: { type: 'string', argLabel: 'url', description: 'Override FLOWAY_URL from environment or .env' },
    'admin-key': { type: 'string', argLabel: 'key', description: 'Override FLOWAY_ADMIN_KEY from environment or .env' },
  },
  notes: [
    'When [file.flwplg] is omitted, auto-discovers a single .flwplg archive in ./dist.',
  ],
  async run({ values, positionals, streams }) {
    const { uploadPluginArchive } = await import('./upload.ts');
    const archivePath = positionals[0];
    const dryRun = booleanOption(values, 'dry-run');
    const url = stringOption(values, 'url');
    const adminKey = stringOption(values, 'admin-key');

    const result = await uploadPluginArchive({
      ...(archivePath !== undefined ? { archivePath } : {}),
      dryRun,
      ...(url !== undefined ? { url } : {}),
      ...(adminKey !== undefined ? { adminKey } : {}),
    });

    if (result.report !== null) {
      const action = dryRun ? 'Validated' : (result.statusCode === 201 ? 'Installed' : 'Updated');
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
    if (result.inUse.length > 0) {
      const formatted = result.inUse
        .map(ref => `${ref.resourceName} (${ref.contributionType}:${ref.contributionId})`)
        .join(', ');
      streams.stderr(`  In use by: ${formatted}`);
    }

    return result.ok ? 0 : 1;
  },
};

export const SDK_CLI_COMMANDS: readonly CliCommandSpec[] = [
  initCommand,
  buildCommand,
  checkCommand,
  updateSdkCommand,
  uploadCommand,
];

export const runCliWithCommands = async (
  argv: readonly string[],
  commands: readonly CliCommandSpec[],
  meta: CliRunnerMeta,
  streams: CliStreams = DEFAULT_STREAMS,
): Promise<number> => {
  const commandByName = new Map(commands.map(cmd => [cmd.name, cmd]));
  const [commandName, ...rest] = argv;

  if (!commandName || commandName === '--help' || commandName === '-h') {
    streams.stdout(formatTopLevelUsage(commands, meta));
    return 0;
  }

  if (commandName === '--version' || commandName === '-V' || commandName === '-v') {
    if (rest.length > 0) {
      streams.stderr(`Unexpected extra argument(s): ${rest.join(', ')}`);
      return 1;
    }
    streams.stdout(`${meta.binName} ${readSdkVersion()}`);
    return 0;
  }

  if (commandName === 'help') {
    if (rest.length === 0) {
      streams.stdout(formatTopLevelUsage(commands, meta));
      return 0;
    }
    if (rest.length > 1) {
      streams.stderr(`Unexpected extra argument(s): ${rest.slice(1).join(', ')}`);
      return 1;
    }
    const target = commandByName.get(rest[0]!);
    if (!target) {
      streams.stderr(`Unknown command "${rest[0]!}".\n\n${formatTopLevelUsage(commands, meta)}`);
      return 1;
    }
    streams.stdout(formatCommandHelp(target, meta));
    return 0;
  }

  const command = commandByName.get(commandName);
  if (!command) {
    streams.stderr(`Unknown command "${commandName}".\n\n${formatTopLevelUsage(commands, meta)}`);
    return 1;
  }

  if (hasHelpFlagBeforeSeparator(rest)) {
    streams.stdout(formatCommandHelp(command, meta));
    return 0;
  }

  const minPositionals = command.minPositionals ?? 0;
  const maxPositionals = command.maxPositionals ?? 0;

  try {
    const parsed = parseArgs({
      args: [...rest],
      strict: true,
      allowPositionals: maxPositionals > 0,
      options: toParseArgsOptions(command.options),
    });

    if (parsed.positionals.length < minPositionals) {
      const label = command.positionalLabel !== undefined ? ` ${command.positionalLabel}` : '';
      streams.stderr(`Missing required argument${label}: ${meta.binName} ${command.usage}`);
      return 1;
    }

    if (parsed.positionals.length > maxPositionals) {
      const extras = parsed.positionals.slice(maxPositionals);
      streams.stderr(`Unexpected extra argument(s): ${extras.join(', ')}\nUsage: ${meta.binName} ${command.usage}`);
      return 1;
    }

    const values = extractScalarOptionValues(parsed.values);

    for (const [flagA, flagB] of command.mutuallyExclusive ?? []) {
      if (
        isOptionProvided(values[flagA], command.options[flagA])
        && isOptionProvided(values[flagB], command.options[flagB])
      ) {
        streams.stderr(
          `Options --${flagA} and --${flagB} cannot be used together.\nUsage: ${meta.binName} ${command.usage}`,
        );
        return 1;
      }
    }

    return await command.run({
      values,
      positionals: parsed.positionals,
      streams,
    });
  } catch (error) {
    streams.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
};

export const runSdkCli = async (
  argv: readonly string[],
  streams: CliStreams = DEFAULT_STREAMS,
): Promise<number> =>
  await runCliWithCommands(
    argv,
    SDK_CLI_COMMANDS,
    { title: 'Floway Plugin SDK CLI', binName: 'floway-plugin' },
    streams,
  );
