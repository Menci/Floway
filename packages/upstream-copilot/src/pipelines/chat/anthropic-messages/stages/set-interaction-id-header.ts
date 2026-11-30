import { v4 } from 'uuid';

import { copilotFactsFor } from '../../../common/facts.ts';
import { parseUserIdMetadata } from '../lib/detect-claude-code-metadata.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Hash the parsed Claude Code session identifier through SHA-256 and format
 * the first 16 bytes as a UUID v4 string for Copilot's `x-interaction-id`.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/api-config.ts
 * - https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/utils.ts#L266-L277
 */
const sessionUuid = async (input: string): Promise<string> => {
  const data = new TextEncoder().encode(input);
  return v4({ random: new Uint8Array(await crypto.subtle.digest('SHA-256', data)) });
};

const shapeSetInteractionIdHeader = async (
  payload: Pick<AnthropicMessagesPayload, 'metadata'>,
  headers: HttpHeaders,
): Promise<HttpHeaders> => {
  const { sessionId } = parseUserIdMetadata(payload.metadata?.user_id ?? undefined);
  return sessionId ? setHeader(headers, 'x-interaction-id', await sessionUuid(sessionId)) : headers;
};

const space = copilotFactsFor<'anthropicMessages'>();

export const setInteractionIdHeader = space.defineStage({
  name: 'copilot.anthropicMessages.setInteractionIdHeader',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const headers = await shapeSetInteractionIdHeader(facts.payload, facts['http.headers']);
    return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
  },
});
