/**
 * Parse Claude Code's `metadata.user_id` fingerprint into
 * `{ safetyIdentifier, sessionId }`. Two formats coexist in the wild:
 *
 *   1. Legacy textual form: `user_<id>_account__session_<sid>`.
 *   2. Modern JSON form: a JSON object carrying `device_id` / `account_uuid`
 *      and `session_id` fields.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/utils.ts#L198
 */

import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';

const LEGACY_SAFETY_IDENTIFIER_RE = /user_([^_]+)_account/;
const LEGACY_SESSION_ID_RE = /_session_(.+)$/;

const stringField = (payload: JsonObject | null, field: string): string | null => {
  const value = payload?.[field];
  return typeof value === 'string' && value.length > 0 ? value : null;
};

const parseJsonUserId = (userId: string): JsonObject | null => {
  try {
    const parsed: unknown = JSON.parse(userId);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export interface ClaudeCodeMetadata {
  safetyIdentifier: string | null;
  sessionId: string | null;
}

export const parseUserIdMetadata = (userId: string | undefined): ClaudeCodeMetadata => {
  if (!userId) return { safetyIdentifier: null, sessionId: null };

  const legacySafetyIdentifier = userId.match(LEGACY_SAFETY_IDENTIFIER_RE)?.[1] ?? null;
  const legacySessionId = userId.match(LEGACY_SESSION_ID_RE)?.[1] ?? null;

  const parsed = legacySafetyIdentifier && legacySessionId ? null : parseJsonUserId(userId);

  return {
    safetyIdentifier: legacySafetyIdentifier ?? stringField(parsed, 'device_id') ?? stringField(parsed, 'account_uuid'),
    sessionId: legacySessionId ?? stringField(parsed, 'session_id'),
  };
};
