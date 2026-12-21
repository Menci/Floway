import { isClaudeCodeShapedRequest, parseMetadataUserID } from './detection.ts';
import { buildClaudeCodeReshapedHeaders } from './headers.ts';
import { applyClaudeCodeMimicry } from './mimicry.ts';
import type { LazyTextBlobStore, TextValue } from '@floway-dev/json-shared';
import { headersToPlainEntries, type HttpHeaders } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel } from '@floway-dev/upstream-shared';

export * from './detection.ts';
export * from './headers.ts';
export * from './mimicry.ts';
export * from './system-blocks.ts';

interface ClaudeCodeProfileInput {
  readonly upstreamId: string;
  readonly model: UpstreamModel;
  readonly payload: AnthropicMessagesPayload<TextValue>;
  readonly headers: HttpHeaders;
  readonly anthropicBeta: readonly string[];
  readonly fileStore?: LazyTextBlobStore | undefined;
  readonly countTokens?: boolean;
}

export const shapeClaudeCodeRequest = async (input: ClaudeCodeProfileInput): Promise<{
  payload: AnthropicMessagesPayload<TextValue>;
  headers: HttpHeaders;
  shaped: boolean;
}> => {
  const headers = new Headers(headersToPlainEntries(input.headers));
  const beta = input.anthropicBeta.length ? input.anthropicBeta.join(',') : headers.get('anthropic-beta');
  if (beta !== null) headers.set('anthropic-beta', beta);
  const shaped = isClaudeCodeShapedRequest({ headers, body: input.payload, upstreamModelId: input.model.upstreamModelId });
  if (shaped) {
    return { payload: input.payload, headers: input.headers, shaped };
  }
  const payload = input.countTokens
    ? input.payload
    : await applyClaudeCodeMimicry(input.payload, input.model, input.upstreamId, input.fileStore);
  const rawUserId = payload.metadata?.user_id;
  const sessionId = typeof rawUserId === 'string' ? parseMetadataUserID(rawUserId)?.sessionId : undefined;
  const wireHeaders = buildClaudeCodeReshapedHeaders(input.model.upstreamModelId, {
    anthropicBeta: input.anthropicBeta,
    stripBillingAttribution: input.model.options.anthropicMessagesStripBillingAttribution,
    sessionId,
  });
  return { payload, headers: wireHeaders, shaped };
};
