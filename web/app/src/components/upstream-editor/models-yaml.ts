import { parse, stringify } from 'yaml';

import { i18n } from '../../i18n';
import type { TFunction } from '../../i18n/translation';
import { upstreamWebRegistry } from '../../upstreams';
import { modelKindsFor } from './endpoints';
import { modelsField, type UpstreamKind, type UpstreamModelConfig } from '@floway-dev/upstream-shared';
import type { UpstreamTranslator } from '@floway-dev/upstream-web';
import { errorMessage } from '@floway-dev/web-lib';

export const serializeModels = (models: UpstreamModelConfig[]): string => stringify(models, {
  indent: 2,
  lineWidth: 0,
});

export type ParsedModels =
  | { ok: true; models: UpstreamModelConfig[] }
  | { ok: false; message: string };

const defaultTranslate = i18n.t.bind(i18n) as unknown as TFunction;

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

  const registration = upstreamWebRegistry.get(upstreamKind);
  if (!modelKindsFor(upstreamKind).includes('rerank') && models.some(model => model.kind === 'rerank')) {
    return { ok: false, message: t('models.editor.yamlErrors.rerankRequiresCustom') };
  }

  if (registration.validateModelsYaml !== undefined) {
    const message = registration.validateModelsYaml(models, t as unknown as UpstreamTranslator);
    if (message !== null) return { ok: false, message };
  }

  return { ok: true, models };
};
