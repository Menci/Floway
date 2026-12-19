import { useId } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  defaultOutputModalitiesForEndpoints,
  hasChatEndpoint,
  hasImageEndpoint,
  hasTextGenerationEndpoint,
  outputModalityConstraintsForEndpoints,
  reconcileGenerationForEndpoints,
  type GenerationModelInfo,
  type InputModality,
  type Modality,
  type ModelEndpoints,
} from '@floway-dev/upstream-shared';
import type { FieldPatch } from '@floway-dev/web-lib';
import { Switch } from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

export function ModelModalitiesFields({
  endpoints,
  generation,
  onChange,
  disabled = false,
  readOnly,
}: {
  endpoints?: ModelEndpoints | undefined;
  generation?: GenerationModelInfo | undefined;
  onChange: (patch: FieldPatch<Pick<GenerationModelInfo, 'modalities' | 'image_detail_original'>>) => void;
  disabled?: boolean | undefined;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const inputLabelId = useId();
  const outputLabelId = useId();
  const showInput = endpoints === undefined || hasChatEndpoint(endpoints);
  const showOutput = showInput || (hasTextGenerationEndpoint(endpoints) && hasImageEndpoint(endpoints));
  if (!showOutput) return null;

  const effectiveEndpoints = endpoints ?? {};
  const constraints = outputModalityConstraintsForEndpoints(effectiveEndpoints);
  const defaultOutput = defaultOutputModalitiesForEndpoints(effectiveEndpoints);
  const input = generation?.modalities?.input ?? ['text'] as const;
  const effectiveOutput = reconcileGenerationForEndpoints(generation, effectiveEndpoints)?.modalities?.output ?? defaultOutput;

  const updateModalities = (
    nextInput: readonly InputModality[],
    nextOutput: readonly Modality[],
    extra: FieldPatch<Pick<GenerationModelInfo, 'image_detail_original'>> = {},
  ) => {
    const modalities = reconcileGenerationForEndpoints(
      { modalities: { input: nextInput, output: nextOutput } },
      effectiveEndpoints,
    )?.modalities;
    onChange({ modalities, ...extra });
  };
  const inputSwitch = (modality: InputModality, label: string) => {
    const checked = input.includes(modality);
    return <Switch checked={checked} disabled={disabled || (checked && input.length === 1)} readOnly={readOnly} label={label} onChange={(_, data) => {
      const next = data.checked ? [...input, modality] : input.filter(value => value !== modality);
      updateModalities(next, effectiveOutput, modality === 'image' ? { image_detail_original: data.checked ? generation?.image_detail_original ?? false : undefined } : {});
    }} />;
  };
  const outputSwitch = (modality: Modality, label: string) => {
    const required = constraints.required.includes(modality);
    const forbidden = constraints.forbidden.includes(modality);
    const checked = effectiveOutput.includes(modality);
    return <Switch
      checked={checked}
      disabled={disabled || required || forbidden || (checked && effectiveOutput.length === 1)}
      readOnly={readOnly}
      label={label}
      onChange={(_, data) => {
        const next = data.checked ? [...effectiveOutput, modality] : effectiveOutput.filter(value => value !== modality);
        updateModalities(input, next);
      }}
    />;
  };
  return (
    <div className="grid gap-3">
      {showInput && <div aria-labelledby={inputLabelId} className="grid gap-3" role="group">
        <Text id={inputLabelId} weight="semibold">{t('models.editor.inputModalities')}</Text>
        <div className="flex flex-wrap gap-4">
          {inputSwitch('text', t('models.editor.textInput'))}
          {inputSwitch('image', t('models.editor.imageInput'))}
          {input.includes('image') && <Switch checked={generation?.image_detail_original === true} disabled={disabled} readOnly={readOnly}
            label={t('models.editor.imageDetailOriginal')} onChange={(_, data) => onChange({ image_detail_original: data.checked })} />}
          {inputSwitch('audio', t('models.editor.audioInput'))}
        </div>
      </div>}
      <div aria-labelledby={outputLabelId} className="grid gap-3" role="group">
        <Text id={outputLabelId} weight="semibold">{t('models.editor.outputModalities')}</Text>
        <div className="flex flex-wrap gap-4">
          {outputSwitch('text', t('models.editor.textOutput'))}
          {outputSwitch('image', t('models.editor.imageOutput'))}
        </div>
      </div>
    </div>
  );
}
