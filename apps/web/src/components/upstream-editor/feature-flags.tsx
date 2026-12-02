import { EditorSection } from './section';
import { fluentComponents } from '../../fluent';
import { useTranslation } from '../../i18n/translation';
import { Dropdown } from '../ui/fluent-form-controls';
import { InlineMarkdown } from '../ui/markdown';
import { OPTIONAL_FLAG_IDS, type FlagDefaults, type FlagId, type FlagOverrides } from '@floway-dev/upstream/browser';

const { Option, Text } = fluentComponents;

type FlagGroupId = 'vendor' | 'shims' | 'apiCompatibility' | 'sanitization';

const flagGroupOrder: readonly FlagGroupId[] = ['vendor', 'shims', 'apiCompatibility', 'sanitization'];

const flagGroupById = {
  'vendor-deepseek': 'vendor',
  'vendor-qwen': 'vendor',
  'vendor-mistral': 'vendor',
  'anthropic-messages-web-search-shim': 'shims',
  'openai-responses-web-search-shim': 'shims',
  'openai-responses-image-generation-shim': 'shims',
  'openai-responses-compact-shim': 'shims',
  'openai-responses-compact-decrypt': 'shims',
  'openai-responses-collaboration-shim': 'shims',
  'openai-responses-agent-message-shim': 'shims',
  'openai-responses-standalone-tool-output-shim': 'shims',
  'serialize-stream-items': 'apiCompatibility',
  'disable-reasoning-on-forced-tool-choice': 'apiCompatibility',
  'empty-tools-tool-choice-none': 'apiCompatibility',
  'openai-responses-null-unresolved-function-call-namespace': 'apiCompatibility',
  'rewrite-mid-conv-system-to-user': 'apiCompatibility',
  'rewrite-disallowed-mid-conv-system-to-user': 'apiCompatibility',
  'rewrite-all-system-to-user': 'apiCompatibility',
  'rewrite-developer-to-system': 'apiCompatibility',
  'rewrite-system-to-developer': 'apiCompatibility',
  'usage-exclusive-cached-tokens': 'apiCompatibility',
  'strip-billing-attribution': 'sanitization',
  'strip-prompt-cache-key': 'sanitization',
  'openai-responses-store-false': 'sanitization',
} as const satisfies Record<FlagId, FlagGroupId>;

export function FeatureFlagsEditor({
  defaults,
  inherited,
  onChange,
  readOnly = false,
  unavailable,
  value,
}: {
  defaults: FlagDefaults;
  inherited?: FlagOverrides | undefined;
  onChange: (value: FlagOverrides) => void;
  readOnly?: boolean | undefined;
  unavailable: readonly FlagId[];
  value: FlagOverrides;
}) {
  const { t } = useTranslation();
  const setState = (id: string, state: 'inherit' | 'on' | 'off') => {
    const next = { ...value } as Record<string, boolean>;
    if (state === 'inherit') delete next[id]; else next[id] = state === 'on';
    onChange(next);
  };
  const inheritedValue = (id: string) => inherited?.[id as keyof FlagOverrides] ?? defaults[id as keyof FlagDefaults] ?? false;
  const groupedFlags = flagGroupOrder.map(id => ({
    id,
    flags: OPTIONAL_FLAG_IDS.filter(flagId => flagGroupById[flagId] === id && !unavailable.includes(flagId)),
  })).filter(group => group.flags.length > 0);

  // Deliberately not `SettingsCard`: a flag row carries a multi-paragraph
  // inline-markdown description, and the card's bordered, rounded, hover-lit
  // surface is more chrome than a list this long reads well with. These rows
  // are separated by a rule and nothing else.
  const renderFlag = (flagId: FlagId) => {
    const state = flagId in value ? (value[flagId] ? 'on' : 'off') : 'inherit';
    const inheritedState = inheritedValue(flagId) ? 'on' : 'off';
    const stateLabel = state === 'inherit'
      ? t('upstreams.editor.flags.inheritResolved', {
          state: t(`upstreams.editor.flags.${inheritedState}`),
        })
      : t(`upstreams.editor.flags.${state}`);
    const label = t(`upstreams.editor.flags.entries.${flagId}.label`);
    const description = t(`upstreams.editor.flags.entries.${flagId}.description`);
    return <section className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-0 border-t border-solid border-fui-divider py-3 first:border-t-0" key={flagId}>
      <div className="grid gap-1 min-w-0">
        <Text weight="semibold">
          <InlineMarkdown>{label}</InlineMarkdown>
        </Text>
        <div className="grid gap-1">
          {/* A description separates its paragraphs with a single newline, which
              markdown reads as a soft break rather than a paragraph boundary, so
              the split is ours and each line is rendered as inline prose. */}
          {description.split('\n').map((line, i) => (
            <Text key={i} size={200} className="text-fui-fg2">
              <InlineMarkdown>{line}</InlineMarkdown>
            </Text>
          ))}
        </div>
      </div>
      <Dropdown
        aria-label={label}
        className="w-[140px]"
        readOnly={readOnly}
        selectedOptions={[state]}
        value={stateLabel}
        onOptionSelect={(_, data) => {
          if (data.optionValue) setState(flagId, data.optionValue as 'inherit' | 'on' | 'off');
        }}
      >
        <Option value="inherit">
          {t('upstreams.editor.flags.inheritResolved', {
            state: t(`upstreams.editor.flags.${inheritedState}`),
          })}
        </Option>
        <Option value="on">{t('upstreams.editor.flags.on')}</Option>
        <Option value="off">{t('upstreams.editor.flags.off')}</Option>
      </Dropdown>
    </section>;
  };

  return <div className="grid gap-5 min-w-0">
    {groupedFlags.map(group => (
      <EditorSection key={group.id} level={3} title={t(`upstreams.editor.flags.groups.${group.id}`)}>
        <div>
          {group.flags.map(renderFlag)}
        </div>
      </EditorSection>
    ))}
  </div>;
}
