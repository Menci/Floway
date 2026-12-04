import { v4 } from 'uuid';

import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { parseUserIdMetadata } from '../lib/claude-code-metadata.ts';
import { required, setHeader } from '@floway-dev/pipeline';

/**
 * Copilot's `x-interaction-id` header threads a conversation through its
 * accounting and trace tooling. We hash the raw session identifier through
 * SHA-256 and format the first 16 bytes as a UUID v4 string, so the on-wire
 * value stays a UUID-shaped opaque identifier rather than leaking the
 * upstream client's raw session id. Same input → same UUID, so trace
 * correlation across requests still works.
 *
 * Fires whenever `parseUserIdMetadata` produces a `sessionId`, regardless of
 * whether the safety-identifier half is also present.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/api-config.ts (prepareInteractionHeaders, getRootSessionId)
 * - https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/utils.ts#L217 (getRootSessionId)
 * - https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/utils.ts#L230 (getUUID)
 */
const textEncoder = new TextEncoder();

const sessionUuid = async (input: string): Promise<string> => {
  const data = textEncoder.encode(input);
  return v4({ random: new Uint8Array(await crypto.subtle.digest('SHA-256', data)) });
};

const space = defineCopilotOpFacts<'anthropicMessages'>();

export const setInteractionIdHeaderStage = space.defineStage({
  name: 'copilot:anthropic-messages:set-interaction-id-header',
  through: {
    request: {
      needs: { payload: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    const { sessionId } = parseUserIdMetadata(facts.payload.body.metadata?.user_id ?? undefined);
    if (!sessionId) return await scope.next(facts);

    return await scope.next({
      ...facts,
      'copilot.headers': setHeader(facts['copilot.headers'], 'x-interaction-id', await sessionUuid(sessionId)),
    });
  },
});
