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

export function DecisionTargetEditor({ onChange, readOnly, showPath = true, value }: {
  readOnly: boolean;
  showPath?: boolean;
  onChange: (target: DecisionTarget) => void;
  value: DecisionTarget;
}) {
  const { t } = useTranslation();
  const effectivePath = value.path ?? DEFAULT_DECISION_PATHS[value.protocol];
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

      {showPath && <Field
        className="min-w-0"
        label={t(readOnly ? 'models.editor.decisionPathReadOnly' : 'models.editor.decisionPath')}
        hint={readOnly ? undefined : t('models.editor.decisionPathHint')}
      >
        <Input
          className="!w-full font-mono"
          readOnly={readOnly}
          placeholder={readOnly ? undefined : DEFAULT_DECISION_PATHS[value.protocol]}
          value={readOnly ? effectivePath : (value.path ?? '')}
          onChange={(_, data) => {
            if (readOnly) return;
            const path = data.value.trim();
            // "Use the protocol default" is the absence of the field; the other
            // target fields keep their value when it is cleared.
            const { path: _path, ...rest } = value;
            onChange(path === '' ? rest : { ...rest, path });
          }}
        />
      </Field>}
    </div>
  </div>;
}
