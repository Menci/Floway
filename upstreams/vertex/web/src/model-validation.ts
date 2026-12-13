import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { isAnthropicVertexModelId, isValidVertexModelId, isVertexEndpointKey } from '@floway-dev/upstream-vertex-shared';
import type { ModelValidationIssue, UpstreamTranslator } from '@floway-dev/upstream-web';

const stripInlineCode = (text: string): string => text.replace(/`([^`]+)`/g, '$1');

export const validateVertexManualModel = (
  model: UpstreamModelConfig,
  hasUpstreamModelId: boolean,
): ModelValidationIssue[] => {
  const issues: ModelValidationIssue[] = [];
  const validVertexId = hasUpstreamModelId && isValidVertexModelId(model.upstreamModelId);
  if (hasUpstreamModelId && !validVertexId) {
    issues.push({ field: 'upstreamModelId', message: 'upstreamVendors.vertex.modelsEditor.vertexModelIdInvalid' });
  }
  if (model.kind !== 'chat') {
    issues.push({ field: 'configuration', message: 'upstreamVendors.vertex.modelsEditor.vertexChatOnly' });
  } else if (Object.keys(model.endpoints).some(key => !isVertexEndpointKey(key))) {
    issues.push({ field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexEndpointsInvalid' });
  } else if (model.endpoints.anthropicMessages !== undefined && validVertexId && !isAnthropicVertexModelId(model.upstreamModelId)) {
    issues.push({ field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexAnthropicPublisher' });
  }
  return issues;
};

const vertexModelError = (
  model: UpstreamModelConfig,
  index: number,
  t: UpstreamTranslator,
): string | null => {
  const itemError = (field: string, reason: string) =>
    t('models.editor.yamlErrors.invalidItem', {
      path: `models[${index}].${field}`,
      reason: stripInlineCode(reason),
    });
  if (!isValidVertexModelId(model.upstreamModelId)) {
    return itemError('upstreamModelId', t('upstreamVendors.vertex.modelsEditor.vertexModelIdInvalid'));
  }
  if (model.kind !== 'chat') {
    return itemError('kind', t('upstreamVendors.vertex.modelsEditor.vertexChatOnly'));
  }
  if (Object.keys(model.endpoints).some(key => !isVertexEndpointKey(key))) {
    return itemError('endpoints', t('upstreamVendors.vertex.modelsEditor.vertexEndpointsInvalid'));
  }
  if (model.endpoints.anthropicMessages !== undefined && !isAnthropicVertexModelId(model.upstreamModelId)) {
    return itemError('endpoints', t('upstreamVendors.vertex.modelsEditor.vertexAnthropicPublisher'));
  }
  return null;
};

export const validateVertexModelsYaml = (
  models: readonly UpstreamModelConfig[],
  t: UpstreamTranslator,
): string | null => {
  for (const [index, model] of models.entries()) {
    const message = vertexModelError(model, index, t);
    if (message !== null) return message;
  }
  return null;
};
