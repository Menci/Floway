import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { diffHostCompatTables, parseHostCompatTable, type HostCompatDiff } from './compat-diff.ts';
import { loadFlowayUrl, readHttpErrorMessage, type LoadFlowayUrlOptions } from './env.ts';
import {
  isValidPluginSdkTarballFilename,
  parsePluginSdkMeta,
  type HostCompatTable,
  type PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';

export interface CommandRunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => CommandRunResult;

export interface UpdatePluginSdkOptions extends LoadFlowayUrlOptions {
  readonly force?: boolean;
  readonly skipTypecheck?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly runCommand?: CommandRunner;
}

export interface UpdatePluginSdkResult {
  readonly ok: boolean;
  readonly upToDate: boolean;
  readonly meta: PluginSdkMeta;
  readonly tarballPath: string;
  readonly packageSpec: string;
  readonly compatDiff: HostCompatDiff | null;
  readonly skillUpdated: boolean;
  readonly typecheckRan: boolean;
  readonly typecheckOk: boolean;
  readonly typecheckOutput: string;
}

const DEFAULT_COMMAND_RUNNER: CommandRunner = (command, args, cwd) => {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
};

const sha256Hex = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const readInstalledHostCompat = (projectDir: string): HostCompatTable | null => {
  const compatPath = join(projectDir, 'node_modules/@floway-dev/plugin-sdk/host-compat.json');
  if (!existsSync(compatPath)) return null;
  const parsed: unknown = JSON.parse(readFileSync(compatPath, 'utf8'));
  return parseHostCompatTable(parsed, compatPath);
};

interface EditablePackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  [key: string]: unknown;
}

const readPackageJson = (pkgPath: string): { readonly raw: string; readonly parsed: EditablePackageJson } => {
  if (!existsSync(pkgPath)) {
    throw new Error(`No package.json found at "${pkgPath}". Run inside a Floway plugin workspace.`);
  }
  const raw = readFileSync(pkgPath, 'utf8');
  return { raw, parsed: JSON.parse(raw) as EditablePackageJson };
};

const getCurrentSdkSpec = (pkg: EditablePackageJson): string | undefined =>
  pkg.dependencies?.['@floway-dev/plugin-sdk'] ?? pkg.devDependencies?.['@floway-dev/plugin-sdk'];

const setSdkSpec = (pkg: EditablePackageJson, spec: string): void => {
  if (pkg.dependencies && Object.hasOwn(pkg.dependencies, '@floway-dev/plugin-sdk')) {
    pkg.dependencies['@floway-dev/plugin-sdk'] = spec;
    return;
  }
  pkg.devDependencies ??= {};
  pkg.devDependencies['@floway-dev/plugin-sdk'] = spec;
};

export const updatePluginSdk = async (
  options: UpdatePluginSdkOptions = {},
): Promise<UpdatePluginSdkResult> => {
  const projectDir = resolve(options.cwd ?? process.cwd());
  const baseUrl = loadFlowayUrl(options);

  const pkgPath = join(projectDir, 'package.json');
  const { raw: previousPkgRaw, parsed: pkg } = readPackageJson(pkgPath);
  const previousCompat = readInstalledHostCompat(projectDir);

  const fetchImpl = options.fetchImpl ?? fetch;

  const metaUrl = `${baseUrl}/api/plugins/sdk/meta.json`;
  const metaResponse = await fetchImpl(metaUrl);
  if (!metaResponse.ok) {
    throw new Error(await readHttpErrorMessage(metaResponse, `Failed to fetch ${metaUrl}`));
  }
  const meta = parsePluginSdkMeta(await metaResponse.json());

  const flowayDir = join(projectDir, '.floway');
  const tarballPath = join(flowayDir, meta.filename);
  const packageSpec = `file:./.floway/${meta.filename}`;
  const installedSdkPkgPath = join(projectDir, 'node_modules/@floway-dev/plugin-sdk/package.json');

  const alreadyMatchingFile = existsSync(tarballPath)
    && sha256Hex(new Uint8Array(readFileSync(tarballPath))) === meta.sha256;
  const alreadyLinked = getCurrentSdkSpec(pkg) === packageSpec;
  const alreadyInstalled = existsSync(installedSdkPkgPath);

  if (!options.force && alreadyMatchingFile && alreadyLinked && alreadyInstalled) {
    return {
      ok: true,
      upToDate: true,
      meta,
      tarballPath,
      packageSpec,
      compatDiff: null,
      skillUpdated: false,
      typecheckRan: false,
      typecheckOk: true,
      typecheckOutput: '',
    };
  }

  const tarballUrl = `${baseUrl}/api/plugins/sdk/tarballs/${encodeURIComponent(meta.filename)}`;
  const tarballResponse = await fetchImpl(tarballUrl);
  if (!tarballResponse.ok) {
    throw new Error(await readHttpErrorMessage(tarballResponse, `Failed to download ${tarballUrl}`));
  }
  const tarballBytes = new Uint8Array(await tarballResponse.arrayBuffer());
  const actualSha = sha256Hex(tarballBytes);
  if (actualSha !== meta.sha256) {
    throw new Error(
      `Downloaded SDK tarball SHA-256 mismatch: expected ${meta.sha256}, got ${actualSha}.`,
    );
  }

  mkdirSync(flowayDir, { recursive: true });
  const previousTarballBytes = existsSync(tarballPath)
    ? new Uint8Array(readFileSync(tarballPath))
    : null;

  const rollback = (): void => {
    writeFileSync(pkgPath, previousPkgRaw, 'utf8');
    if (previousTarballBytes !== null) {
      writeFileSync(tarballPath, previousTarballBytes);
    } else {
      rmSync(tarballPath, { force: true });
    }
  };

  writeFileSync(tarballPath, tarballBytes);
  setSdkSpec(pkg, packageSpec);
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  const runCommand = options.runCommand ?? DEFAULT_COMMAND_RUNNER;
  let installRes: CommandRunResult;
  try {
    // package.json was just updated to the new tarball, so refresh pnpm-lock.yaml even under CI=true.
    installRes = runCommand('pnpm', ['install', '--ignore-scripts', '--no-frozen-lockfile'], projectDir);
  } catch (error) {
    rollback();
    throw error;
  }
  if (installRes.status !== 0) {
    rollback();
    const output = [installRes.stdout.trim(), installRes.stderr.trim()].filter(Boolean).join('\n');
    throw new Error(`\`pnpm install\` failed with exit code ${installRes.status}:\n${output}`);
  }

  // Only prune superseded SDK tarballs after `pnpm install` has committed the new one.
  for (const existing of readdirSync(flowayDir)) {
    if (existing !== meta.filename && isValidPluginSdkTarballFilename(existing)) {
      rmSync(join(flowayDir, existing), { force: true });
    }
  }

  const nextCompat = readInstalledHostCompat(projectDir);
  const compatDiff = previousCompat !== null && nextCompat !== null
    ? diffHostCompatTables(previousCompat, nextCompat)
    : null;

  let skillUpdated = false;
  const installedSkillPath = join(projectDir, 'node_modules/@floway-dev/plugin-sdk/SKILL.md');
  const workspaceSkillPath = join(projectDir, '.agents/skills/floway-plugin/SKILL.md');
  if (existsSync(installedSkillPath)) {
    const nextSkillBytes = readFileSync(installedSkillPath);
    const prevSkillBytes = existsSync(workspaceSkillPath) ? readFileSync(workspaceSkillPath) : null;
    if (prevSkillBytes === null || !prevSkillBytes.equals(nextSkillBytes)) {
      mkdirSync(dirname(workspaceSkillPath), { recursive: true });
      writeFileSync(workspaceSkillPath, nextSkillBytes);
      skillUpdated = true;
    }
  }

  let typecheckRan = false;
  let typecheckOk = true;
  let typecheckOutput = '';
  if (!options.skipTypecheck) {
    typecheckRan = true;
    const tscRes = runCommand('pnpm', ['exec', 'tsc', '--noEmit'], projectDir);
    typecheckOk = tscRes.status === 0;
    typecheckOutput = [tscRes.stdout.trim(), tscRes.stderr.trim()].filter(Boolean).join('\n');
  }

  return {
    ok: typecheckOk,
    upToDate: false,
    meta,
    tarballPath,
    packageSpec,
    compatDiff,
    skillUpdated,
    typecheckRan,
    typecheckOk,
    typecheckOutput,
  };
};
