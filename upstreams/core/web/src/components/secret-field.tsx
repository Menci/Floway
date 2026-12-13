import { EyeOffRegular, EyeRegular } from '@fluentui/react-icons';
import { useState } from 'react';
import { Controller, useFormContext } from 'react-hook-form';

import { useTranslation } from '../translation';
import type { UpstreamEditorValues } from '../types';
import { SecretInput, TooltipIconButton } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Field } = fluentComponents;

type ApiKeyConfigValues = UpstreamEditorValues<{ apiKey?: string | null }>;

export function ApiKeySecretField({ readOnly }: { readOnly: boolean }) {
  const { t } = useTranslation();
  const { control } = useFormContext<ApiKeyConfigValues>();
  const [visible, setVisible] = useState(false);
  return <Field label={t('upstreamWeb.editor.fields.apiKey')}>
    <Controller
      control={control}
      name="config.apiKey"
      render={({ field }) => (
        <SecretInput
          revealed={visible}
          value={field.value ?? ''}
          onBlur={field.onBlur}
          onChange={(_, data) => field.onChange(data.value)}
          placeholder="sk-..."
          readOnly={readOnly}
          contentAfter={
            <TooltipIconButton
              icon={visible ? <EyeOffRegular /> : <EyeRegular />}
              label={visible ? t('upstreamWeb.editor.actions.hideSecret') : t('upstreamWeb.editor.actions.showSecret')}
              onClick={() => setVisible(value => !value)}
            />
          }
        />
      )}
    />
  </Field>;
}
