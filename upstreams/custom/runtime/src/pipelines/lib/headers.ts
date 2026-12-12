import type { CustomAuthStyle, CustomUpstreamConfig } from '../../config.ts';
import { ANTHROPIC_VERSION } from '../../fetch.ts';
import {
  deleteHeader,
  hasHeader,
  secret,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

export interface ApplyCustomProtocolHeadersOptions {
  readonly bodyKind?: HttpRequestBody['kind'];
}

// Protocol credentials and body Content-Type take precedence over operator-configured headers.
export const applyCustomProtocolHeaders = (
  config: CustomUpstreamConfig,
  authStyle: CustomAuthStyle,
  baseHeaders: HttpHeaders,
  options: ApplyCustomProtocolHeadersOptions = {},
): HttpHeaders => {
  let headers = deleteHeader(baseHeaders, 'authorization');
  headers = deleteHeader(headers, 'x-api-key');
  headers = deleteHeader(headers, 'x-goog-api-key');

  if (config.apiKey !== '') {
    if (authStyle === 'x-api-key') {
      headers = setHeader(headers, 'x-api-key', secret(config.apiKey));
      if (!hasHeader(headers, 'anthropic-version')) {
        headers = setHeader(headers, 'anthropic-version', ANTHROPIC_VERSION);
      }
    } else if (authStyle === 'bearer') {
      headers = setHeader(headers, 'authorization', secret(`Bearer ${config.apiKey}`));
    } else {
      headers = setHeader(headers, 'x-goog-api-key', secret(config.apiKey));
    }
  }

  const bodyKind = options.bodyKind ?? 'json';
  return bodyKind === 'json'
    ? setHeader(headers, 'content-type', 'application/json')
    : deleteHeader(headers, 'content-type');
};
