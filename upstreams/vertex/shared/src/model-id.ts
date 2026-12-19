// Pure Vertex model identity and endpoint rules shared with the browser editor.

import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';

export const VERTEX_GENERATION_ENDPOINT_KEYS = [
  'openaiChatCompletions',
  'anthropicMessages',
  'geminiGenerateContent',
] as const;

const VERTEX_ENDPOINT_KEYS = [...VERTEX_GENERATION_ENDPOINT_KEYS, 'decision'] as const;

const VERTEX_ENDPOINT_SET = new Set<string>(VERTEX_ENDPOINT_KEYS);

export const isVertexEndpointKey = (key: string): boolean => VERTEX_ENDPOINT_SET.has(key);

// An operator may write a model as `publisher/model`, the form the
// OpenAI-compatible endpoint takes, or bare.
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
export const splitVertexModelId = (upstreamModelId: string): { publisher: string | undefined; model: string } => {
  const slash = upstreamModelId.indexOf('/');
  return slash < 0
    ? { publisher: undefined, model: upstreamModelId }
    : { publisher: upstreamModelId.slice(0, slash), model: upstreamModelId.slice(slash + 1) };
};

const isValidParts = ({ publisher, model }: { publisher: string | undefined; model: string }): boolean =>
  !(publisher?.trim() === '' || model.trim() === '' || model.includes('/'));

export const isValidVertexModelId = (upstreamModelId: string): boolean =>
  isValidParts(splitVertexModelId(upstreamModelId));

const assertVertexModelId = (upstreamModelId: string): { publisher: string | undefined; model: string } => {
  const parts = splitVertexModelId(upstreamModelId);
  if (!isValidParts(parts)) {
    throw new Error(`Vertex model id ${upstreamModelId} must be a bare model id or publisher/model`);
  }
  return parts;
};

export const isAnthropicVertexModelId = (upstreamModelId: string): boolean => {
  const parts = splitVertexModelId(upstreamModelId);
  return isValidParts(parts) && (parts.publisher === undefined || parts.publisher === 'anthropic');
};

export const assertAnthropicPublisher = (upstreamModelId: string): string => {
  const { publisher, model } = assertVertexModelId(upstreamModelId);
  if (publisher !== undefined && publisher !== 'anthropic') {
    throw new Error(`Vertex model ${upstreamModelId} is published by ${publisher}, not anthropic, so it has no Anthropic Messages surface`);
  }
  return model;
};

export const assertVertexManualModel = (model: Pick<UpstreamModelConfig, 'upstreamModelId' | 'kind' | 'endpoints'>): void => {
  const { publisher } = assertVertexModelId(model.upstreamModelId);
  const unsupported = Object.keys(model.endpoints).filter(key => !isVertexEndpointKey(key));
  if (unsupported.length > 0) {
    throw new Error(`model ${model.upstreamModelId} declares ${unsupported.join(', ')}; Vertex AI serves only ${VERTEX_ENDPOINT_KEYS.join(', ')}`);
  }
  if (model.kind === 'decision') {
    if (model.endpoints.decision === undefined || Object.keys(model.endpoints).length !== 1) {
      throw new Error(`decision model ${model.upstreamModelId} must declare the decision endpoint alone`);
    }
    // The Decisions API names its model in the body, where a publisher prefix
    // has no meaning.
    if (publisher !== undefined) {
      throw new Error(`decision model ${model.upstreamModelId} must be a bare model id`);
    }
    return;
  }
  if (model.kind !== 'generation') {
    throw new Error(`model ${model.upstreamModelId} has kind ${model.kind}; Vertex AI serves only generation and decision models`);
  }
  if (model.endpoints.decision !== undefined) {
    throw new Error(`generation model ${model.upstreamModelId} declares decision; only a decision model declares the decision endpoint`);
  }
  if (model.endpoints.anthropicMessages !== undefined) {
    assertAnthropicPublisher(model.upstreamModelId);
  }
};
