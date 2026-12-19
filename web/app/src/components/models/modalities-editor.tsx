import { useId } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  INPUT_MODALITY_ORDER,
  OUTPUT_MODALITY_ORDER,
  type GenerationModelInfo,
  type Modality,
  type OutputModalityConstraints,
} from '@floway-dev/upstream-shared';
import type { FieldPatch } from '@floway-dev/web-lib';
import { Switch } from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

const EMPTY_CONSTRAINTS: OutputModalityConstraints = { required: [], forbidden: [] };

export function ModelModalitiesFields({
  constraints = EMPTY_CONSTRAINTS,
  generation,
  defaultOutput = ['text'],
  onChange,
  disabled = false,
  readOnly,
}: {
  constraints?: OutputModalityConstraints | undefined;
  generation?: GenerationModelInfo | undefined;
  defaultOutput?: readonly Modality[] | undefined;
  onChange: (patch: FieldPatch<Pick<GenerationModelInfo, 'modalities' | 'image_detail_original'>>) => void;
  disabled?: boolean | undefined;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const inputLabelId = useId();
  const outputLabelId = useId();
  const input = generation?.modalities?.input ?? ['text'] as const;
  const output = generation?.modalities?.output ?? defaultOutput;
  const effectiveOutput = OUTPUT_MODALITY_ORDER.filter(
    modality => !constraints.forbidden.includes(modality)
      && (constraints.required.includes(modality) || output.includes(modality)),
  );
  const canonicalDefaultOutput = OUTPUT_MODALITY_ORDER.filter(value => defaultOutput.includes(value));
  const updateModalities = (
    nextInput: readonly typeof input[number][],
    nextOutput: readonly typeof output[number][],
    extra: FieldPatch<Pick<GenerationModelInfo, 'image_detail_original'>> = {},
  ) => {
    const normalizedInput = INPUT_MODALITY_ORDER.filter(value => nextInput.includes(value));
    const normalizedOutput = OUTPUT_MODALITY_ORDER.filter(value => nextOutput.includes(value));
    const matchesDefault = normalizedInput.length === 1
      && normalizedInput[0] === 'text'
      && normalizedOutput.length === canonicalDefaultOutput.length
      && normalizedOutput.every((value, index) => value === canonicalDefaultOutput[index]);
    onChange({
      modalities: matchesDefault ? undefined : { input: normalizedInput, output: normalizedOutput },
      ...extra,
    });
  };
  const inputSwitch = (modality: typeof input[number], label: string) => {
    const checked = input.includes(modality);
    return <Switch checked={checked} disabled={disabled || (checked && input.length === 1)} readOnly={readOnly} label={label} onChange={(_, data) => {
      const next = data.checked ? [...input, modality] : input.filter(value => value !== modality);
      updateModalities(next, effectiveOutput, modality === 'image' ? { image_detail_original: data.checked ? generation?.image_detail_original ?? false : undefined } : {});
    }} />;
  };
  const outputSwitch = (modality: typeof output[number], label: string) => {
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
      <div aria-labelledby={inputLabelId} className="grid gap-3" role="group">
        <Text id={inputLabelId} weight="semibold">{t('models.editor.inputModalities')}</Text>
        <div className="flex flex-wrap gap-4">
          {inputSwitch('text', t('models.editor.textInput'))}
          {inputSwitch('image', t('models.editor.imageInput'))}
          {input.includes('image') && <Switch checked={generation?.image_detail_original === true} disabled={disabled} readOnly={readOnly}
            label={t('models.editor.imageDetailOriginal')} onChange={(_, data) => onChange({ image_detail_original: data.checked })} />}
          {inputSwitch('audio', t('models.editor.audioInput'))}
        </div>
      </div>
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
