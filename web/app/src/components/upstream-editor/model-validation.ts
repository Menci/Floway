import { upstreamWebRegistry } from '../../upstreams';
import { pricingEntryDraftsFor, pricingIsValid } from './pricing-model';
import {
  kindForEndpoints,
  modelsField,
  validateOutputModalitiesForEndpoints,
  type UpstreamKind,
  type UpstreamModelConfig,
  validateUpstreamPath,
} from '@floway-dev/upstream-shared';
import type { ModelValidationField, ModelValidationIssue } from '@floway-dev/upstream-web';

export type { ModelValidationField, ModelValidationIssue };

export const modelValidationIssues = (model: UpstreamModelConfig, upstreamKind: UpstreamKind): ModelValidationIssue[] => {
  const issues: ModelValidationIssue[] = [];
  const hasUpstreamModelId = model.upstreamModelId.trim() !== '';
  if (!hasUpstreamModelId) {
    issues.push({ field: 'upstreamModelId', message: 'models.editor.upstreamIdRequired' });
  }
  if (Object.keys(model.endpoints).length === 0) {
    issues.push({ field: 'endpoints', message: 'models.editor.endpointsRequired' });
  }

  const vendorValidator = upstreamWebRegistry.get(upstreamKind).validateManualModel;
  if (vendorValidator !== undefined) {
    issues.push(...vendorValidator(model, hasUpstreamModelId));
  }

  const effectiveKind = Object.keys(model.endpoints).length === 0 ? null : kindForEndpoints(model.endpoints);
  if (effectiveKind === 'rerank' && model.rerankTarget === undefined) {
    issues.push({ field: 'rerankTarget', message: 'models.editor.rerankTargetRequired' });
  } else if (effectiveKind !== null && effectiveKind !== 'rerank' && model.rerankTarget !== undefined) {
    issues.push({ field: 'rerankTarget', message: 'models.editor.rerankTargetUnexpected' });
  } else if (model.rerankTarget?.path !== undefined && !validateUpstreamPath(model.rerankTarget.path, 'path').ok) {
    issues.push({ field: 'rerankTarget', message: 'models.editor.rerankPathInvalid' });
  }
  if (effectiveKind !== null && effectiveKind !== 'decision' && model.decisionTarget !== undefined) {
    issues.push({ field: 'decisionTarget', message: 'models.editor.decisionTargetUnexpected' });
  } else if (model.decisionTarget?.path !== undefined && !validateUpstreamPath(model.decisionTarget.path, 'path').ok) {
    issues.push({ field: 'decisionTarget', message: 'models.editor.decisionPathInvalid' });
  }

  if (model.generation?.modalities !== undefined) {
    const violation = validateOutputModalitiesForEndpoints(model.endpoints, model.generation.modalities.output);
    if (violation === 'missing-image-output') {
      issues.push({ field: 'configuration', message: 'models.editor.imageEndpointRequiresImageOutput' });
    } else if (violation === 'unexpected-text-output') {
      issues.push({ field: 'configuration', message: 'models.editor.imageOnlyEndpointsDisallowTextOutput' });
    }
  }
  const effort = model.generation?.reasoning?.effort;
  if (effort && (effort.supported.length === 0 || !effort.default || !effort.supported.includes(effort.default) || effort.supported.some(item => item.toLowerCase() === 'none'))) {
    issues.push({ field: 'reasoning', message: 'models.editor.invalidEffort' });
  }
  const budget = model.generation?.reasoning?.budget_tokens;
  if (budget?.min !== undefined && budget.max !== undefined && budget.max < budget.min) {
    issues.push({ field: 'reasoning', message: 'models.editor.invalidBudget' });
  }
  if (!pricingIsValid(pricingEntryDraftsFor(model.pricing), model.pricing)) {
    issues.push({ field: 'pricing', message: 'models.editor.invalidPricing' });
  }
  if (issues.length > 0) return issues;

  try {
    modelsField([model], 'model');
  } catch {
    issues.push({ field: 'configuration', message: 'models.editor.invalidConfiguration' });
  }
  return issues;
};

export const modelsAreValid = (models: readonly UpstreamModelConfig[], upstreamKind: UpstreamKind) =>
  models.every(model => modelValidationIssues(model, upstreamKind).length === 0);
