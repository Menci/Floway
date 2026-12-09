import { normalizeCompactionResult } from './item-id-membrane.ts';
import { compactionResponse } from '../../../../compaction.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import type {
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  formatBufferedBodySnippet,
  parseJsonObjectFromBufferedBody,
  UpstreamContractError,
  type DecodeProtocolScalarContext,
} from '@floway-dev/upstream';

export const decodeCopilotCompactionResult = (
  body: BufferedHttpBody,
  { req, head }: DecodeProtocolScalarContext<'openaiResponsesCompact'>,
): OpenAIResponsesCompactionResultEx => {
  const raw = parseJsonObjectFromBufferedBody<OpenAIResponsesResultEx>(body, head);
  if (!Array.isArray(raw.output)) {
    const snippet = formatBufferedBodySnippet(body);
    throw new UpstreamContractError(
      `Copilot compaction response (${head.status}) missing output array: ${snippet}`,
      {
        status: head.status,
        contentType: getHeader(head.headers, 'content-type') ?? null,
        bodySnippet: snippet,
        headers: head.headers,
      },
    );
  }
  return normalizeCompactionResult(compactionResponse(req.payload.input, raw));
};
