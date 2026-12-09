import { parse, stringify } from 'yaml';

import { i18n } from '../../i18n';
import type { TFunction } from '../../i18n/translation';
import { errorMessage } from '../../lib/error-message';
import { modelsField, type UpstreamKind, type UpstreamModelConfig } from '@floway-dev/upstream/browser';
import { isAnthropicVertexModelId, isValidVertexModelId, isVertexEndpointKey } from '@floway-dev/upstream-vertex/browser';

export const serializeModels = (models: UpstreamModelConfig[]): string => stringify(models, {
  indent: 2,
  lineWidth: 0,
});

export type ParsedModels =
  | { ok: true; models: UpstreamModelConfig[] }
  | { ok: false; message: string };

const defaultTranslate = i18n.t.bind(i18n) as unknown as TFunction;

const stripInlineCode = (text: string): string => text.replace(/`([^`]+)`/g, '$1');

const sanitizeReason = (reason: string): string => reason.replace(/\s*===\s*/g, ' is ');

const formatYamlSyntaxMessage = (error: unknown): string => {
  const full = errorMessage(error);
  const firstLine = full.split('\n')[0]?.trim().replace(/:$/, '') ?? '';
  return firstLine || full;
};

const formatSchemaError = (error: unknown, t: TFunction): string => {
  const raw = errorMessage(error);
  const itemMatch = /^(?:Malformed )?dashboard (models\[\d+\][^\s:]*)(?::\s*|\s+)(.+)$/.exec(raw);
  if (itemMatch) {
    const [, path, reason] = itemMatch;
    return t('models.editor.yamlErrors.invalidItem', {
      path: path!,
      reason: sanitizeReason(reason!.trim()),
    });
  }
  const stripped = raw
    .replace(/^Malformed dashboard upstream config:\s*/, '')
    .replace(/^Malformed dashboard\s+/, '');
  return sanitizeReason(stripped);
};

const vertexModelError = (
  model: UpstreamModelConfig,
  index: number,
  t: TFunction,
): string | null => {
  const itemError = (field: string, reason: string) =>
    t('models.editor.yamlErrors.invalidItem', {
      path: `models[${index}].${field}`,
      reason: stripInlineCode(reason),
    });
  if (!isValidVertexModelId(model.upstreamModelId)) {
    return itemError('upstreamModelId', t('models.editor.vertexModelIdInvalid'));
  }
  if (model.kind !== 'chat') {
    return itemError('kind', t('models.editor.vertexChatOnly'));
  }
  if (Object.keys(model.endpoints).some(key => !isVertexEndpointKey(key))) {
    return itemError('endpoints', t('models.editor.vertexEndpointsInvalid'));
  }
  if (model.endpoints.anthropicMessages !== undefined && !isAnthropicVertexModelId(model.upstreamModelId)) {
    return itemError('endpoints', t('models.editor.vertexAnthropicPublisher'));
  }
  return null;
};

export const parseModels = (
  text: string,
  upstreamKind: UpstreamKind,
  t: TFunction = defaultTranslate,
): ParsedModels => {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return {
      ok: false,
      message: t('models.editor.yamlErrors.invalidSyntax', { message: formatYamlSyntaxMessage(error) }),
    };
  }

  if (!Array.isArray(raw)) {
    return { ok: false, message: t('models.editor.yamlErrors.notArray') };
  }

  let models: UpstreamModelConfig[];
  try {
    models = modelsField(raw, 'dashboard');
  } catch (error) {
    return { ok: false, message: formatSchemaError(error, t) };
  }

  if (upstreamKind !== 'custom' && models.some(model => model.kind === 'rerank')) {
    return { ok: false, message: t('models.editor.yamlErrors.rerankRequiresCustom') };
  }

  if (upstreamKind === 'vertex') {
    for (const [index, model] of models.entries()) {
      const message = vertexModelError(model, index, t);
      if (message !== null) return { ok: false, message };
    }
  }

  return { ok: true, models };
};
