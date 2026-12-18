import { api } from '../../api/client';
import type { PluginSdkMeta } from '@floway-dev/gateway-plugins-shared';
import { errorMessage, errorMessageFromPayload } from '@floway-dev/web-lib';

export const buildPluginSdkAgentPrompt = (origin: string): string => {
  const baseUrl = origin.replace(/\/+$/, '');
  const skillUrl = `${baseUrl}/api/plugins/sdk/skill.md`;
  return `Fetch the skill ${skillUrl} and follow its instructions to build a Floway plugin for ${baseUrl}.`;
};

export const downloadPluginSdkTarball = async (sdkMeta: PluginSdkMeta): Promise<string | null> => {
  try {
    const response = await api.api.plugins.sdk.tarballs[':filename'].$get({
      param: { filename: sdkMeta.filename },
    });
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
      link.download = sdkMeta.filename;
      link.click();
    } finally {
      URL.revokeObjectURL(url);
    }
    return null;
  } catch (error) {
    return errorMessage(error);
  }
};
