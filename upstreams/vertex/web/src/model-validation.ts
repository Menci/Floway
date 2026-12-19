import type { UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { isAnthropicVertexModelId, isValidVertexModelId, isVertexEndpointKey } from '@floway-dev/upstream-vertex-shared';
import type { ModelValidationIssue, UpstreamTranslator } from '@floway-dev/upstream-web';

const stripInlineCode = (text: string): string => text.replace(/`([^`]+)`/g, '$1');

const isVertexDecisionModel = (model: UpstreamModelConfig): boolean =>
  model.kind === 'decision' && model.endpoints.decision !== undefined && Object.keys(model.endpoints).length === 1;

export const validateVertexManualModel = (
  model: UpstreamModelConfig,
  hasUpstreamModelId: boolean,
): ModelValidationIssue[] => {
  const issues: ModelValidationIssue[] = [];
  const validVertexId = hasUpstreamModelId && isValidVertexModelId(model.upstreamModelId);
  if (hasUpstreamModelId && !validVertexId) {
    issues.push({ field: 'upstreamModelId', message: 'upstreamVendors.vertex.modelsEditor.vertexModelIdInvalid' });
  }
  if (model.kind === 'decision' && model.decisionTarget !== undefined) {
    issues.push({ field: 'decisionTarget', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionTargetUnexpected' });
  }
  if (model.kind !== 'generation' && model.kind !== 'decision') {
    issues.push({ field: 'configuration', message: 'upstreamVendors.vertex.modelsEditor.vertexModelKinds' });
  } else if (Object.keys(model.endpoints).some(key => !isVertexEndpointKey(key))) {
    issues.push({ field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexEndpointsInvalid' });
  } else if (model.kind === 'decision' && !isVertexDecisionModel(model)) {
    issues.push({ field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionEndpoints' });
  } else if (model.kind === 'decision' && validVertexId && model.upstreamModelId.includes('/')) {
    issues.push({ field: 'upstreamModelId', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionModelId' });
  } else if (model.kind === 'generation' && model.endpoints.decision !== undefined) {
    issues.push({ field: 'endpoints', message: 'upstreamVendors.vertex.modelsEditor.vertexDecisionEndpoints' });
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
  if (model.kind === 'decision' && model.decisionTarget !== undefined) {
    return itemError('decisionTarget', t('upstreamVendors.vertex.modelsEditor.vertexDecisionTargetUnexpected'));
  }
  if (model.kind !== 'generation' && model.kind !== 'decision') {
    return itemError('kind', t('upstreamVendors.vertex.modelsEditor.vertexModelKinds'));
  }
  if (Object.keys(model.endpoints).some(key => !isVertexEndpointKey(key))) {
    return itemError('endpoints', t('upstreamVendors.vertex.modelsEditor.vertexEndpointsInvalid'));
  }
  if (model.kind === 'decision') {
    if (!isVertexDecisionModel(model)) return itemError('endpoints', t('upstreamVendors.vertex.modelsEditor.vertexDecisionEndpoints'));
    if (model.upstreamModelId.includes('/')) return itemError('upstreamModelId', t('upstreamVendors.vertex.modelsEditor.vertexDecisionModelId'));
    return null;
  }
  if (model.endpoints.decision !== undefined) return itemError('endpoints', t('upstreamVendors.vertex.modelsEditor.vertexDecisionEndpoints'));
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
