import type { InferResponseType } from 'hono/client';
import { z } from 'zod';

import type { api } from '../../api/client';
import { codexAutoReviewFallbacksSchema } from '@floway-dev/agent-setup/browser';

// Annotated with the gateway's own literal so a bump there fails this
// assignment instead of silently rejecting every backup the deployment writes.
export const BACKUP_FILE_VERSION: InferResponseType<typeof api.api.export.$get, 200>['version'] = 29;
const supportedVersions = z.literal([28, BACKUP_FILE_VERSION]);

const backupFileSchema = z.object({
  version: supportedVersions,
  exportedAt: z.string(),
  data: z.object({
    users: z.array(z.unknown()),
    userPreferences: z.array(z.unknown()),
    groups: z.array(z.unknown()),
    accessRecords: z.array(z.unknown()),
    apiKeys: z.array(z.unknown()),
    upstreams: z.array(z.unknown()),
    proxies: z.array(z.unknown()),
    usage: z.array(z.unknown()),
    searchUsage: z.array(z.unknown()),
    upstreamMetrics: z.array(z.unknown()),
    performance: z.array(z.unknown()).exactOptional(),
    performanceIncluded: z.boolean(),
    searchConfig: z.unknown(),
    siteSettings: z.strictObject({
      siteName: z.string().nullable(),
      codexAutoReviewFallbacks: codexAutoReviewFallbacksSchema.exactOptional(),
    }),
  }).strict().superRefine((data, ctx) => {
    if (data.performanceIncluded !== (data.performance !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'performance must be present exactly when performanceIncluded is true',
        path: ['performance'],
      });
    }
  }),
}).strict().refine(file => file.version === 28 || file.data.siteSettings.codexAutoReviewFallbacks !== undefined, {
  path: ['data', 'siteSettings', 'codexAutoReviewFallbacks'],
});

export type BackupFile = z.infer<typeof backupFileSchema>;
export type BackupFileData = BackupFile['data'];

export type BackupParseFailure =
  | { ok: false; kind: 'invalidJson' }
  | { ok: false; kind: 'unsupportedVersion'; found: number; expected: string }
  | { ok: false; kind: 'invalidStructure'; details?: string | undefined };

export type ParsedBackupFile =
  | { ok: true; payload: BackupFile }
  | BackupParseFailure;

const issuePaths = (error: z.ZodError): string | undefined => {
  const paths = [...new Set(error.issues
    .map(issue => issue.path.map(String).join('.'))
    .filter(path => path.length > 0))];
  return paths.length > 0 ? paths.join(', ') : undefined;
};

export const parseBackupFile = (raw: string): ParsedBackupFile => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    if (cause instanceof SyntaxError) return { ok: false, kind: 'invalidJson' };
    throw cause;
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const version = (parsed as Record<string, unknown>).version;
    if (typeof version === 'number' && Number.isFinite(version) && !supportedVersions.safeParse(version).success) {
      return { ok: false, kind: 'unsupportedVersion', found: version, expected: [...supportedVersions.values].join(', ') };
    }
  }
  const result = backupFileSchema.safeParse(parsed);
  if (result.success) return { ok: true, payload: result.data };
  const details = issuePaths(result.error);
  return details !== undefined
    ? { ok: false, kind: 'invalidStructure', details }
    : { ok: false, kind: 'invalidStructure' };
};
