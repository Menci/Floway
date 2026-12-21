import { parseCustomConfigFromSnapshot } from '../../config.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, optional, required, service, type HttpHeaders } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel, UpstreamServices, UpstreamSnapshot } from '@floway-dev/upstream';
import { shapeClaudeCodeRequest } from '@floway-dev/upstream/client-profiles';

export const customClaudeCodeProfileStage = (countTokens = false) => defineStep({
  name: 'custom:claude-code-profile',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
      anthropicBeta: required<readonly string[]>(),
      'outbound.http.headers': optional<HttpHeaders>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  execute: async (req, scope) => {
    if (parseCustomConfigFromSnapshot(req.upstream).clientProfile !== 'claude-code') {
      return await scope.next({ ...req, 'outbound.http.headers': req['outbound.http.headers'] ?? [] });
    }
    const shaped = await shapeClaudeCodeRequest({
      upstreamId: req.upstream.id,
      model: req.model,
      payload: req.payload,
      headers: req['outbound.http.headers'] ?? [],
      anthropicBeta: req.anthropicBeta,
      fileStore: scope.services.fileStore,
      countTokens,
    });
    return await scope.next({ ...req, payload: shaped.payload, 'outbound.http.headers': shaped.headers });
  },
});
