import { api } from '../../api/client';
import type { PluginSdkMeta } from '@floway-dev/gateway-plugins-shared';
import { errorMessage, errorMessageFromPayload } from '@floway-dev/web-lib';

export const buildPluginSdkAgentPrompt = (origin: string, sdkMeta: PluginSdkMeta): string => {
  const baseUrl = origin.replace(/\/+$/, '');
  const metaUrl = `${baseUrl}/api/plugins/sdk/meta.json`;
  const skillUrl = `${baseUrl}/api/plugins/sdk/skill.md`;
  const tarballUrl = `${baseUrl}/api/plugins/sdk/tarballs/${encodeURIComponent(sdkMeta.filename)}`;
  const shortCommit = sdkMeta.commit.slice(0, 8);

  return [
    `Build a Floway .flwplg plugin targeting ${baseUrl} using the self-hosted @floway-dev/plugin-sdk (v${sdkMeta.version}, commit ${shortCommit}, host contract epoch ${sdkMeta.hostContractEpoch}, sha256 ${sdkMeta.sha256}).`,
    '',
    'SDK endpoints (all require the x-floway-admin-key header):',
    `- Metadata: ${metaUrl}`,
    `- Skill guide: ${skillUrl}`,
    `- SDK tarball: ${tarballUrl}`,
    '',
    '1. Configure .env (never commit .env):',
    '```dotenv',
    `FLOWAY_URL=${baseUrl}`,
    'FLOWAY_ADMIN_KEY=<your-floway-admin-key>',
    '```',
    '',
    '2. Download the SDK tarball and skill.md:',
    '```bash',
    'source .env',
    'mkdir -p .floway',
    `curl -fsSL -H "x-floway-admin-key: $FLOWAY_ADMIN_KEY" "${tarballUrl}" -o ".floway/${sdkMeta.filename}"`,
    `curl -fsSL -H "x-floway-admin-key: $FLOWAY_ADMIN_KEY" "${skillUrl}" -o "SKILL.md"`,
    '```',
    '',
    '3. Read SKILL.md, install the local SDK tarball, and scaffold the plugin workspace:',
    '```bash',
    'pnpm init',
    `pnpm add -D "file:./.floway/${sdkMeta.filename}" typescript --ignore-scripts`,
    `pnpm exec floway-plugin init . --sdk-tarball "file:./.floway/${sdkMeta.filename}" --force`,
    'pnpm install --ignore-scripts',
    '```',
    '',
    '4. Build, validate, and upload the .flwplg archive:',
    '```bash',
    'pnpm exec floway-plugin build',
    'pnpm exec floway-plugin check ./dist/<plugin-id>-<version>.flwplg',
    'pnpm exec floway-plugin upload --dry-run',
    'pnpm exec floway-plugin upload',
    '```',
    '(Pass --upgrade to floway-plugin upload when upgrading an installed plugin.)',
    '',
    '5. Whenever this Floway instance upgrades, sync the SDK and SKILL.md:',
    '```bash',
    'pnpm exec floway-plugin update-sdk',
    '```',
  ].join('\n');
};

const downloadResponseBlob = async (
  fetchResponse: () => Promise<Response>,
  filename: string,
): Promise<string | null> => {
  try {
    const response = await fetchResponse();
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const payload: unknown = await response.json();
        const parsed = errorMessageFromPayload(payload);
        if (parsed) message = parsed;
      } catch {
        // Non-JSON error body; keep status summary.
      }
      return message;
    }

    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
    } finally {
      URL.revokeObjectURL(url);
    }
    return null;
  } catch (error) {
    return errorMessage(error);
  }
};

export const downloadPluginSdkTarball = (sdkMeta: PluginSdkMeta): Promise<string | null> =>
  downloadResponseBlob(
    () => api.api.plugins.sdk.tarballs[':filename'].$get({ param: { filename: sdkMeta.filename } }),
    sdkMeta.filename,
  );

export const downloadPluginSdkSkill = (): Promise<string | null> =>
  downloadResponseBlob(
    () => api.api.plugins.sdk['skill.md'].$get(),
    'SKILL.md',
  );
