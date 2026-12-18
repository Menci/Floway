import { useTranslation } from '../../i18n/translation';
import { DEFAULT_RERANK_PATHS, type RerankProtocol } from '@floway-dev/protocols/rerank';
import type { RerankTarget } from '@floway-dev/upstream-shared';
import { Dropdown, Input, TWO_COLUMN_FORM_CLASS } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Field, Option } = fluentComponents;

const RERANK_PROTOCOLS: readonly RerankProtocol[] = [
  'cohere-v1',
  'cohere-v2',
  'jina-v1',
  'voyage-v1',
  'dashscope-compatible',
  'dashscope-native',
];

export function RerankTargetEditor({ onChange, readOnly, value }: {
  readOnly: boolean;
  onChange: (target: RerankTarget) => void;
  value: RerankTarget;
}) {
  const { t } = useTranslation();
  const labelFor = (protocol: RerankProtocol) => t(`models.editor.rerankProtocols.${protocol}`);
  const effectivePath = value.path ?? DEFAULT_RERANK_PATHS[value.protocol];

  return <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
    <Field className="min-w-0" label={t('models.editor.rerankProtocol')}>
      <Dropdown
        readOnly={readOnly}
        selectedOptions={[value.protocol]}
        value={labelFor(value.protocol)}
        onOptionSelect={(_, data) => data.optionValue !== undefined && onChange({ ...value, protocol: data.optionValue as RerankProtocol })}
      >
        {RERANK_PROTOCOLS.map(protocol => (
          <Option key={protocol} value={protocol}>{labelFor(protocol)}</Option>
        ))}
      </Dropdown>
    </Field>

    <Field
      className="min-w-0"
      label={t(readOnly ? 'models.editor.rerankPathReadOnly' : 'models.editor.rerankPath')}
      hint={readOnly ? undefined : t('models.editor.rerankPathHint')}
    >
      <Input
        className="!w-full font-mono"
        readOnly={readOnly}
        placeholder={readOnly ? undefined : DEFAULT_RERANK_PATHS[value.protocol]}
        value={readOnly ? effectivePath : (value.path ?? '')}
        onChange={(_, data) => {
          if (readOnly) return;
          const path = data.value.trim();
          // "Use the protocol default" is the absence of the field rather
          // than an empty string.
          onChange(path === '' ? { protocol: value.protocol } : { ...value, path });
        }}
      />
    </Field>
  </div>;
}
