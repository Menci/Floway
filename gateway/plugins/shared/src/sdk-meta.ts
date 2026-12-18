import { z } from 'zod';

const PLUGIN_SDK_TARBALL_FILENAME_PATTERN = /^floway-plugin-sdk-[a-z0-9-]+-[0-9a-f]{8}\.tgz$/;

export const isValidPluginSdkTarballFilename = (filename: string): boolean =>
  PLUGIN_SDK_TARBALL_FILENAME_PATTERN.test(filename);

const pluginSdkMetaSchema = z.object({
  version: z.string().min(1),
  commit: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'SDK sha256 must be a 64-char lowercase hex digest'),
  filename: z.string().regex(
    PLUGIN_SDK_TARBALL_FILENAME_PATTERN,
    'SDK filename must match floway-plugin-sdk-<commit>-<sha8>.tgz',
  ),
  hostContractEpoch: z.number().int().positive(),
  generatedAt: z.string().min(1),
  sizeBytes: z.number().int().positive(),
}).strict();

export type PluginSdkMeta = z.infer<typeof pluginSdkMetaSchema>;

export const parsePluginSdkMeta = (raw: unknown): PluginSdkMeta =>
  pluginSdkMetaSchema.parse(raw);
