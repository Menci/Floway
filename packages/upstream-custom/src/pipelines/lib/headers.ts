import type { CustomAuthStyle, CustomUpstreamConfig } from '../../config.ts';
import { ANTHROPIC_VERSION } from '../../fetch.ts';
import {
  deleteHeader,
  getHeaders,
  hasHeader,
  secret,
  setHeader,
  type HttpHeaderEntry,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

export interface ResolveCustomHeadersOptions {
  readonly anthropicBeta?: readonly string[];
  readonly bodyKind?: HttpRequestBody['kind'];
}

export const resolveCustomHeaders = (
  config: CustomUpstreamConfig,
  authStyle: CustomAuthStyle,
  inboundHeaders: HttpHeaders,
  options: ResolveCustomHeadersOptions = {},
): HttpHeaders => {
  // Emit configured and passthrough rules in exact rule order as separate
  // entries; inbound headers without a passthrough rule are never forwarded.
  const ruleEntries: HttpHeaderEntry[] = [];
  for (const rule of config.ingressHeadersRules) {
    const key = rule.key.toLowerCase();
    if (rule.value !== null) {
      ruleEntries.push([key, rule.value]);
    } else {
      for (const clientValue of getHeaders(inboundHeaders, key)) {
        ruleEntries.push([key, clientValue]);
      }
    }
  }

  // Apply protocol credentials and transport-owned headers authoritatively
  // after operator rules so credentials and framing cannot be overwritten.
  let headers: HttpHeaders = ruleEntries;
  headers = deleteHeader(headers, 'authorization');
  headers = deleteHeader(headers, 'x-api-key');
  headers = deleteHeader(headers, 'x-goog-api-key');

  if (config.apiKey !== '') {
    if (authStyle === 'x-api-key') {
      headers = setHeader(headers, 'x-api-key', secret(config.apiKey));
      if (!hasHeader(headers, 'anthropic-version')) {
        headers = setHeader(headers, 'anthropic-version', ANTHROPIC_VERSION);
      }
    } else if (authStyle === 'bearer') {
      headers = setHeader(headers, 'Authorization', secret(`Bearer ${config.apiKey}`));
    } else {
      headers = setHeader(headers, 'x-goog-api-key', secret(config.apiKey));
    }
  }

  if (options.anthropicBeta !== undefined) {
    headers = deleteHeader(headers, 'anthropic-beta');
    if (options.anthropicBeta.length > 0) {
      headers = setHeader(headers, 'anthropic-beta', options.anthropicBeta.join(','));
    }
  }

  const bodyKind = options.bodyKind ?? 'json';
  headers = bodyKind === 'json'
    ? setHeader(headers, 'Content-Type', 'application/json')
    : deleteHeader(headers, 'content-type');

  return headers;
};
