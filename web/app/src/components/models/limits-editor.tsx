import type { TFunction } from '../../i18n/translation';
import { limitKeysForKind, type ModelLimitKey } from './limits';
import type { ModelEndpoints, ModelKind, ModelLimits } from '@floway-dev/upstream-shared';
import { Field, Input } from '@floway-dev/web-winui';

// The three limits the gateway surfaces, in the order every editor states
// them. Labels are shared because both the upstream editor and the alias
// metadata editor name the same quantity.
const LIMIT_LABELS: Readonly<Record<ModelLimitKey, string>> = {
  max_context_window_tokens: 'models.limits.context',
  max_prompt_tokens: 'models.limits.prompt',
  max_output_tokens: 'models.limits.output',
};

const LIMIT_EXAMPLES: Readonly<Record<ModelLimitKey, string>> = {
  max_context_window_tokens: '1050000',
  max_prompt_tokens: '922000',
  max_output_tokens: '128000',
};

// Stateless by design: each editor owns how it stores a limit (an upstream row
// patches its config, an alias patches its announced metadata), so this states
// only which fields the kind has and hands back the raw string.
export function ModelLimitsFields({
  columnGapClass,
  endpoints,
  limits,
  onChange,
  readOnly,
  t,
  kind,
  errorFor,
}: {
  columnGapClass: string;
  endpoints?: ModelEndpoints | undefined;
  limits: ModelLimits | undefined;
  onChange: (key: ModelLimitKey, raw: string) => void;
  readOnly: boolean;
  t: TFunction;
  kind: ModelKind;
  errorFor?: ((key: ModelLimitKey) => string | undefined) | undefined;
}) {
  const keys = limitKeysForKind(kind, endpoints);
  if (keys.length === 0) return null;
  return <div className={`grid gap-4 max-[760px]:grid-cols-1 ${columnGapClass} ${keys.length === 3 ? 'grid-cols-3' : 'grid-cols-1'}`}>
    {keys.map(key => {
      const error = errorFor?.(key);
      return <Field
        key={key}
        className="min-w-0"
        label={t(LIMIT_LABELS[key])}
        {...(error === undefined ? {} : { validationMessage: error, validationState: 'error' as const })}
      >
        <Input
          className="!w-full"
          min={0}
          placeholder={t('models.limits.example', { value: LIMIT_EXAMPLES[key] })}
          readOnly={readOnly}
          type="number"
          value={limits?.[key] === undefined ? '' : String(limits[key])}
          onChange={(_, data) => onChange(key, data.value)}
        />
      </Field>;
    })}
  </div>;
}
