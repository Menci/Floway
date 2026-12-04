import { test } from 'vitest';

import { setInteractionIdHeaderStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/set-interaction-id-header.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

// Known SHA-256 → UUID v4 vectors, computed once by hand and stored here so
// any drift in the hashing or UUID-formatting logic surfaces as a clear
// regression. Format follows caozhiyuan's `getUUID`:
// https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/utils.ts#L230
const SESS_ALONE_UUID = '19be0c9e-9a65-43eb-be80-efb2770d4510';

test('Interaction-id forwarded as a SHA-256 UUID even when only the sessionId half is parseable', async () => {
  // OpenCode-like payloads sometimes ship session_id without a paired
  // device_id / account_uuid; we still want trace correlation in that case.
  const { forwardedHeaders } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: setInteractionIdHeaderStage,
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }],
        metadata: { user_id: JSON.stringify({ session_id: 'sess-alone' }) },
      },
      anthropicBeta: [],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'x-interaction-id'), SESS_ALONE_UUID);
});
