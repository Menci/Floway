import { appendHeader, deleteHeader } from '@floway-dev/http';
import type { HttpHeaders } from '@floway-dev/http';

// https://github.com/anthropics/anthropic-sdk-typescript/blob/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/resources/beta/beta.ts#L622-L635
export const headersForAnthropicMessagesCall = (ordinaryHeaders: HttpHeaders, anthropicBeta: readonly string[]): HttpHeaders => {
  const headers = deleteHeader(ordinaryHeaders, 'anthropic-beta');
  return anthropicBeta.length > 0 ? appendHeader(headers, 'anthropic-beta', anthropicBeta.join(',')) : headers;
};
