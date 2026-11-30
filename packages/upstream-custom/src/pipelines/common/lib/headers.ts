import { ANTHROPIC_VERSION, type CustomAuthStyle, type CustomUpstreamConfig } from '../../../config.ts';
import { appendHeader, filterHeaders, getHeaders, hasHeader, setHeader, type HttpHeaders } from '@floway-dev/http';
import { secret } from '@floway-dev/pipeline';

// Anthropic ingress and translation own the beta list; operator rules control
// every other incoming header name.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/resources/beta/beta.ts#L622-L635
export const applyIngressHeaderRules = (
  incoming: HttpHeaders,
  config: CustomUpstreamConfig,
  auth: CustomAuthStyle,
): HttpHeaders => {
  const headers: HttpHeaders = auth === 'x-api-key'
    ? filterHeaders(incoming, name => name === 'anthropic-beta')
    : [];
  for (const { key, value } of config.ingressHeadersRules) {
    if (value === null) {
      for (const admitted of getHeaders(incoming, key)) headers.push([key, admitted]);
    } else {
      headers.push([key, value]);
    }
  }
  return headers;
};

export const applyAuthAndContentType = (
  filtered: HttpHeaders,
  config: CustomUpstreamConfig,
  auth: CustomAuthStyle,
  contentType: string,
): HttpHeaders => {
  let headers: HttpHeaders = [...filtered];
  if (config.apiKey !== '') {
    const apiKey = secret(config.apiKey);
    // https://developers.openai.com/api/reference/overview
    // https://platform.claude.com/docs/en/api/messages
    // https://ai.google.dev/gemini-api/docs/api-key
    if (auth === 'bearer') headers = setHeader(headers, 'authorization', apiKey.map(value => `Bearer ${value}`));
    else headers = setHeader(headers, auth, apiKey);
    if (auth === 'x-api-key' && !hasHeader(headers, 'anthropic-version')) {
      headers = appendHeader(headers, 'anthropic-version', ANTHROPIC_VERSION);
    }
  }
  return setHeader(headers, 'content-type', contentType);
};
