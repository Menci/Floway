import { normalizeCompactionResult } from './item-id-membrane.ts';
import { compactionResponse } from '../../../../compaction.ts';
import { getHeader } from '@floway-dev/pipeline';
import type {
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  parseJsonScalarBody,
  UpstreamContractError,
  type DecodeProtocolScalarContext,
} from '@floway-dev/upstream';

const diagnosticDecoder = new TextDecoder();

export const decodeCopilotCompactionResult = (
  bytes: Uint8Array,
  { req, head }: DecodeProtocolScalarContext<'openaiResponsesCompact'>,
): OpenAIResponsesCompactionResultEx => {
  const raw = parseJsonScalarBody<OpenAIResponsesResultEx>(bytes, head);
  if (!Array.isArray(raw.output)) {
    const snippet = diagnosticDecoder.decode(bytes.subarray(0, 1024));
    throw new UpstreamContractError(
      `Copilot compaction response (${head.status}) missing output array: ${snippet}`,
      {
        status: head.status,
        contentType: getHeader(head.headers, 'content-type') ?? null,
        bodySnippet: snippet,
      },
    );
  }
  return normalizeCompactionResult(compactionResponse(req.payload.input, raw));
};
