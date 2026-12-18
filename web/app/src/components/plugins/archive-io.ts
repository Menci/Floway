import { api } from '../../api/client';
import {
  PLUGIN_ARCHIVE_EXTENSION,
  type PluginRuntimeReport,
  type PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';
import { errorMessage, errorMessageFromPayload } from '@floway-dev/web-lib';

const filenameFromContentDisposition = (header: string | null, fallback: string): string => {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/.exec(header);
  return match?.[1] ?? fallback;
};

export const archiveUploadOptions = (bytes: ArrayBuffer, signal?: AbortSignal) => ({
  headers: { 'Content-Type': 'application/octet-stream' },
  init: { body: bytes, ...(signal !== undefined ? { signal } : {}) },
});

export const downloadBlobResponse = async (
  request: () => Promise<Response>,
  fallbackFilename: string,
): Promise<string | null> => {
  let response: Response;
  try {
    response = await request();
  } catch (error) {
    return errorMessage(error);
  }

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const extracted = errorMessageFromPayload(await response.json());
      if (extracted !== null && extracted.length > 0) message = extracted;
    } catch {
      // Non-JSON error body; keep HTTP status summary.
    }
    return message;
  }

  let blob: Blob;
  try {
    blob = await response.blob();
  } catch (error) {
    return errorMessage(error);
  }

  const filename = filenameFromContentDisposition(response.headers.get('content-disposition'), fallbackFilename);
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
};

export const downloadPluginArchive = (plugin: PluginRuntimeReport): Promise<string | null> =>
  downloadBlobResponse(
    () => api.api.plugins[':id'].archive.$get({ param: { id: plugin.id } }),
    `${plugin.id}-${plugin.version}${PLUGIN_ARCHIVE_EXTENSION}`,
  );

export const downloadPluginSdkTarball = (sdkMeta: PluginSdkMeta): Promise<string | null> =>
  downloadBlobResponse(
    () => api.api.plugins.sdk.tarballs[':filename'].$get({ param: { filename: sdkMeta.filename } }),
    sdkMeta.filename,
  );
