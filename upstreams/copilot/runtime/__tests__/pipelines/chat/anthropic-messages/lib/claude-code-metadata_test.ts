import { test } from 'vitest';

import {
  deriveSessionInteractionId,
  parseUserIdMetadata,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/claude-code-metadata.ts';
import { assertEquals } from '@floway-dev/test-utils';

// Known SHA-256 → UUID v4 vector (matches caozhiyuan/copilot-api `getUUID`).
// https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/utils.ts#L230
const SESS_ALONE_UUID = '19be0c9e-9a65-43eb-be80-efb2770d4510';

test('parseUserIdMetadata extracts both halves from the legacy textual form', () => {
  assertEquals(parseUserIdMetadata('user_acct-abc_account__session_sess-xyz'), {
    safetyIdentifier: 'acct-abc',
    sessionId: 'sess-xyz',
  });
});

test('parseUserIdMetadata falls back to account_uuid when device_id is missing', () => {
  const userId = JSON.stringify({ account_uuid: 'acct-2', session_id: 'sess-3' });
  assertEquals(parseUserIdMetadata(userId), { safetyIdentifier: 'acct-2', sessionId: 'sess-3' });
});

test('deriveSessionInteractionId hashes sessionId deterministically into a UUID v4', async () => {
  assertEquals(await deriveSessionInteractionId('sess-alone'), SESS_ALONE_UUID);
});
