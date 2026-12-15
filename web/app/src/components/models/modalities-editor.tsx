import { useId } from 'react';

import { useTranslation } from '../../i18n/translation';
import type { ChatModelInfo } from '@floway-dev/upstream-shared';
import type { FieldPatch } from '@floway-dev/web-lib';
import { Switch } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

export function ModelModalitiesFields({ chat, onChange, disabled = false, readOnly }: {
  chat?: ChatModelInfo | undefined;
  onChange: (patch: FieldPatch<Pick<ChatModelInfo, 'modalities' | 'image_detail_original'>>) => void;
  disabled?: boolean | undefined;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const inputLabelId = useId();
  const outputLabelId = useId();
  const input = chat?.modalities?.input ?? ['text'] as const;
  const output = chat?.modalities?.output ?? ['text'] as const;
  const updateModalities = (
    nextInput: readonly typeof input[number][],
    nextOutput: readonly typeof output[number][],
    extra: FieldPatch<Pick<ChatModelInfo, 'image_detail_original'>> = {},
  ) => {
    const textOnly = nextInput.length === 1 && nextInput[0] === 'text' && nextOutput.length === 1 && nextOutput[0] === 'text';
    onChange({
      modalities: textOnly ? undefined : { input: nextInput, output: nextOutput },
      ...extra,
    });
  };
  const inputSwitch = (modality: typeof input[number], label: string) => {
    const checked = input.includes(modality);
    return <Switch checked={checked} disabled={disabled || (checked && input.length === 1)} readOnly={readOnly} label={label} onChange={(_, data) => {
      const next = data.checked ? [...input, modality] : input.filter(value => value !== modality);
      updateModalities(next, output, modality === 'image' ? { image_detail_original: data.checked ? chat?.image_detail_original ?? false : undefined } : {});
    }} />;
  };
  const outputSwitch = (modality: typeof output[number], label: string) => {
    const checked = output.includes(modality);
    return <Switch checked={checked} disabled={disabled || (checked && output.length === 1)} readOnly={readOnly} label={label} onChange={(_, data) => {
      const next = data.checked ? [...output, modality] : output.filter(value => value !== modality);
      updateModalities(input, next);
    }} />;
  };
  return (
    <div className="grid gap-3">
      <div aria-labelledby={inputLabelId} className="grid gap-3" role="group">
        <Text id={inputLabelId} weight="semibold">{t('models.editor.inputModalities')}</Text>
        <div className="flex flex-wrap gap-4">
          {inputSwitch('text', t('models.editor.textInput'))}
          {inputSwitch('image', t('models.editor.imageInput'))}
          {input.includes('image') && <Switch checked={chat?.image_detail_original === true} disabled={disabled} readOnly={readOnly}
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
