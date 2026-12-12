import { useId } from 'react';

import type { KeySource } from './source';
import { useTranslation } from '../../i18n/translation';
import { ChoiceGroup, useDangerTextClass, Input } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

export function KeySourceControl({
  customKey,
  disabled,
  error,
  onCustomKeyChange,
  onSourceChange,
  source,
}: {
  customKey: string;
  disabled: boolean;
  error?: string | undefined;
  onCustomKeyChange: (value: string) => void;
  onSourceChange: (value: KeySource) => void;
  source: KeySource;
}) {
  const { t } = useTranslation();
  const dangerText = useDangerTextClass();
  const label = t('apiKeys.form.customKey');
  const errorId = useId();

  return (
    <div
      aria-describedby={error ? errorId : undefined}
      aria-label={label}
      className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 min-w-0 max-[620px]:grid-cols-1"
      role="group"
    >
      <ChoiceGroup
        ariaLabel={label}
        items={[
          { value: 'generate', label: t('apiKeys.source.generate'), disabled },
          { value: 'custom', label: t('apiKeys.source.custom'), disabled },
        ]}
        onChange={value => onSourceChange(value as KeySource)}
        value={source}
      />
      <Input
        aria-invalid={Boolean(error)}
        aria-label={label}
        disabled={disabled || source !== 'custom'}
        onChange={(_, data) => onCustomKeyChange(data.value)}
        placeholder={t('apiKeys.form.customKeyPlaceholder')}
        value={customKey}
      />
      {error && (
        <Text
          className={`col-start-2 max-[620px]:col-start-1 ${dangerText}`}
          id={errorId}
          role="alert"
          size={200}
        >
          {error}
        </Text>
      )}
    </div>
  );
}
