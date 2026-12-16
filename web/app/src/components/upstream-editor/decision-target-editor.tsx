import { useTranslation } from '../../i18n/translation';
import { DECISION_PROTOCOLS, type DecisionProtocol, DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import type { DecisionTarget } from '@floway-dev/upstream-shared';
import { Dropdown, Input, TWO_COLUMN_FORM_CLASS } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Field, Option } = fluentComponents;

const PROTOCOL_LABELS: Record<DecisionProtocol, string> = {
  'typesafe-systemone': 'System One',
  'openai-decisions': 'OpenAI Decisions',
  'gemini-decisions': 'Gemini Decisions',
};

export function DecisionTargetEditor({ onChange, readOnly, value }: {
  readOnly: boolean;
  onChange: (target: DecisionTarget) => void;
  value: DecisionTarget;
}) {
  const { t } = useTranslation();
  return <div className="grid gap-3">
    <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
      <Field className="min-w-0" label={t('models.editor.decisionProtocol')}>
        <Dropdown
          readOnly={readOnly}
          selectedOptions={[value.protocol]}
          value={PROTOCOL_LABELS[value.protocol]}
          onOptionSelect={(_, data) => data.optionValue !== undefined && onChange({ ...value, protocol: data.optionValue as DecisionProtocol })}
        >
          {DECISION_PROTOCOLS.map(protocol => (
            <Option key={protocol} value={protocol}>{PROTOCOL_LABELS[protocol]}</Option>
          ))}
        </Dropdown>
      </Field>

      <Field className="min-w-0" label={t('models.editor.decisionPath')} hint={t('models.editor.decisionPathHint')}>
        <Input
          className="!w-full font-mono"
          readOnly={readOnly}
          placeholder={DEFAULT_DECISION_PATHS[value.protocol]}
          value={value.path ?? ''}
          onChange={(_, data) => {
            const path = data.value.trim();
            // "Use the protocol default" is the absence of the field; the other
            // target fields keep their value when it is cleared.
            const { path: _path, ...rest } = value;
            onChange(path === '' ? rest : { ...rest, path });
          }}
        />
      </Field>
    </div>
  </div>;
}
