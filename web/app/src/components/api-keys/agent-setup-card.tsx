import { useMemo, useState } from 'react';

import type { ApiKey, ControlPlaneModel } from '../../api/types';
import claudeIconUrl from '../../assets/claude-color.svg';
import codexIconUrl from '../../assets/codex.svg';
import ompIconUrl from '../../assets/omp.svg';
import piIconUrl from '../../assets/pi.svg';
import { Trans, useTranslation } from '../../i18n/translation';
import { filterModelOptions } from '../models/model-query';
import {
  buildAgentClaudeSnippet,
  buildAgentCodexSnippet,
  codexUnixCredentialSnippet,
  codexWindowsCredentialSnippet,
  detectAgentSetupPlatform,
  type AgentSetupConfiguration,
  type AgentSetupLease,
  type AgentSetupPlatform,
} from './agent-setup';
import { buildAgentModelOptions, rankAgentSetupModels, type ClaudePicker } from './agent-setup-models';
import { agentSetupCommand, useAgentSetup } from './use-agent-setup';
import { type PiThinkingLevel, piThinkingLevelMap, piThinkingLevels } from '@floway-dev/gateway-agent-setup-shared';
import { Combobox, Dropdown, Input, infoLabelSlot, PANE_GAP_CLASS, SECTION_STACK_CLASS, TWO_COLUMN_FORM_CLASS, OutcomeMessageBar, SectionHeader, SwitchSetting } from '@floway-dev/web-ui';
import type { ClipboardCopy } from '@floway-dev/web-ui';
import { CodeBlock } from '@floway-dev/web-ui/code-block';
import {
  Button,
  Field,
  Option,
  Tab,
  TabList,
  Text,
} from '@floway-dev/web-winui';

type Agent = 'claude' | 'codex' | 'pi' | 'omp';
type Platform = AgentSetupPlatform;
// The option that stands for no override. Model overrides reject NUL at the
// gateway boundary, so this UI-only value cannot collide with an opaque model
// id.
const MODEL_DEFAULT = '\u0000default';
const FIELD_GRID_CLASS = `${TWO_COLUMN_FORM_CLASS} gap-3`;
// Sized for the 960px settings-card layout (about 680px beside the agent tab
// column), so Claude model pickers step cleanly 3 -> 2 -> 1 instead of five
// narrow columns designed for a full-bleed panel.
const CLAUDE_MODEL_GRID_CLASS = 'grid gap-3 grid-cols-[repeat(3,minmax(0,1fr))] max-[960px]:grid-cols-[repeat(2,minmax(0,1fr))] max-[680px]:grid-cols-[minmax(0,1fr)]';
// https://code.claude.com/docs/en/settings#available-settings
const claudeCleanupPeriods = [180, 365, 99999] as const satisfies readonly NonNullable<AgentSetupConfiguration['claudeCode']['cleanupPeriodDays']>[];
// Claude Code's effort is a closed setting rather than the open, upstream-owned
// string Codex takes, so the picker offers the levels the setup contract
// accepts and nothing else.
// https://docs.claude.com/en/docs/claude-code/settings
const claudeEffortLevels = ['low', 'medium', 'high', 'xhigh'] as const satisfies readonly NonNullable<AgentSetupConfiguration['claudeCode']['effortLevel']>[];
const AGENT_TABS = [
  { value: 'claude', icon: claudeIconUrl, labelKey: 'apiKeys.configuration.claudeCode' },
  { value: 'codex', icon: codexIconUrl, labelKey: 'apiKeys.configuration.codex' },
  { value: 'pi', icon: piIconUrl, labelKey: 'apiKeys.configuration.pi' },
  { value: 'omp', icon: ompIconUrl, labelKey: 'apiKeys.configuration.omp' },
] as const;
const CLAUDE_MODEL_PICKERS = [
  { picker: 'default', field: 'model', labelKey: 'apiKeys.agentSetup.defaultModel' },
  { picker: 'fable', field: 'defaultFableModel', labelKey: 'apiKeys.agentSetup.fableModel' },
  { picker: 'opus', field: 'defaultOpusModel', labelKey: 'apiKeys.agentSetup.opusModel' },
  { picker: 'sonnet', field: 'defaultSonnetModel', labelKey: 'apiKeys.agentSetup.sonnetModel' },
  { picker: 'haiku', field: 'defaultHaikuModel', labelKey: 'apiKeys.agentSetup.haikuModel' },
] as const;
const CLAUDE_TOGGLES = [
  { field: 'modelDiscovery', labelKey: 'apiKeys.agentSetup.modelDiscovery', hintKey: null },
  { field: 'optOutAiAttribution', labelKey: 'apiKeys.agentSetup.optOutAiAttribution', hintKey: 'apiKeys.agentSetup.optOutAiAttributionHint' },
  { field: 'disableAutoMemory', labelKey: 'apiKeys.agentSetup.disableAutoMemory', hintKey: null },
  { field: 'disableAgentView', labelKey: 'apiKeys.agentSetup.disableAgentView', hintKey: 'apiKeys.agentSetup.disableAgentViewHint' },
  { field: 'disableArtifact', labelKey: 'apiKeys.agentSetup.disableArtifact', hintKey: 'apiKeys.agentSetup.disableArtifactHint' },
] as const;

export function AgentSetupCard({
  clipboard,
  initialApiKeyId = null,
  initialError = null,
  initialLease = null,
  models,
  selectedKey,
}: {
  initialApiKeyId?: string | null | undefined;
  initialError?: string | null | undefined;
  initialLease?: AgentSetupLease | null | undefined;
  models: ControlPlaneModel[];
  clipboard: ClipboardCopy;
  selectedKey: ApiKey;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<'setup' | 'snippets'>('setup');
  const [agent, setAgent] = useState<Agent>('claude');
  const [platform, setPlatform] = useState<Platform>(() => detectAgentSetupPlatform(window.navigator.platform, window.navigator.userAgent));
  const setup = useAgentSetup(selectedKey.id, initialLease, initialError, initialApiKeyId);

  const scripts = setup.lease?.scripts[agent];
  const scriptPath = platform === 'unix' ? scripts?.sh : scripts?.ps1;
  // Both shells comment with `#`, so a pending command holds its shape while a lease is acquired.
  const command = scriptPath
    ? agentSetupCommand(window.location.origin, scriptPath, platform)
    : `# ${t('apiKeys.agentSetup.commandPending')}`;

  const usesExtension = agent === 'pi' || agent === 'omp';
  const effectiveView = usesExtension ? 'setup' : view;
  const showLeaseLiveness = effectiveView === 'setup' && setup.lease !== null && !setup.terminated;

  return <div className="grid gap-4 min-w-0">
    <SectionHeader level={2} title={t('apiKeys.configuration.title')} actions={
      !usesExtension && (
        <TabList aria-label={t('apiKeys.agentSetup.accessMethod')} onTabSelect={(_, data) => setView(data.value === 'snippets' ? 'snippets' : 'setup')} selectedValue={view} size="small">
          <Tab value="setup">{t('apiKeys.agentSetup.setupTab')}</Tab>
          <Tab value="snippets">{t('apiKeys.agentSetup.snippetsTab')}</Tab>
        </TabList>
      )
    } />

    <div className={`grid ${PANE_GAP_CLASS} min-w-0 grid-cols-[190px_minmax(0,1fr)] max-[680px]:grid-cols-1`}>
      <nav className="grid content-start">
        <TabList aria-label={t('apiKeys.agentSetup.agent')} onTabSelect={(_, data) => setAgent(data.value === 'codex' || data.value === 'pi' || data.value === 'omp' ? data.value : 'claude')} selectedValue={agent} vertical>
          {AGENT_TABS.map(tab => (
            <Tab key={tab.value} value={tab.value} icon={<img alt="" className="h-4 w-4" src={tab.icon} />}>
              {t(tab.labelKey)}
            </Tab>
          ))}
        </TabList>
      </nav>

      <div className="grid gap-4 min-w-0 content-start grid-cols-[minmax(0,1fr)]">
        {setup.terminated && <OutcomeMessageBar intent="warning">{t('apiKeys.agentSetup.expired')}</OutcomeMessageBar>}
        {setup.createError && !setup.lease
          ? <OutcomeMessageBar
              action={<Button appearance="secondary" onClick={setup.retryCreate} size="small">{t('apiKeys.agentSetup.retry')}</Button>}
              onDismiss={setup.dismissError}
            >{setup.createError}</OutcomeMessageBar>
          : setup.error && <OutcomeMessageBar onDismiss={setup.dismissError}>{setup.error}</OutcomeMessageBar>}

        <AgentConfigurationFields agent={agent} configuration={setup.draft} models={models} onChange={setup.updateDraft} />

        {effectiveView === 'snippets'
          ? <AgentConfigSnippets agent={agent} apiKey={selectedKey.key} configuration={setup.draft} clipboard={clipboard} onPlatformChange={setPlatform} platform={platform} />
          : <div className="border-t border-t-solid border-fui-divider pt-4">
              <CodeBlock
                code={command}
                copyOutcome={clipboard.outcomeFor(`agent-setup-${agent}-${platform}`)}
                disabled={!setup.canCopy}
                header={<PlatformTabs onChange={setPlatform} platform={platform} />}
                language={platform === 'unix' ? 'bash' : 'powershell'}
                onCopy={() => setup.canCopy && clipboard.copy(command, `agent-setup-${agent}-${platform}`)}
              />
            </div>}

        {showLeaseLiveness && (
          <Text size={200} className="text-fui-fg2">
            {t('apiKeys.agentSetup.expires')}
          </Text>
        )}
      </div>
    </div>
  </div>;
}

function PlatformTabs({ onChange, platform }: { onChange: (platform: Platform) => void; platform: Platform }) {
  const { t } = useTranslation();
  return <TabList
    aria-label={t('apiKeys.agentSetup.platform')}
    onTabSelect={(_, data) => onChange(data.value === 'windows' ? 'windows' : 'unix')}
    selectedValue={platform}
    size="small"
  >
    <Tab value="unix">macOS / Linux</Tab>
    <Tab value="windows">Windows</Tab>
  </TabList>;
}

function AgentConfigSnippets({ agent, apiKey, clipboard, configuration, onPlatformChange, platform }: {
  agent: Agent;
  apiKey: string;
  configuration: AgentSetupConfiguration;
  clipboard: ClipboardCopy;
  onPlatformChange: (platform: Platform) => void;
  platform: Platform;
}) {
  const { t } = useTranslation();
  const origin = window.location.origin;
  if (agent === 'claude') {
    const snippet = buildAgentClaudeSnippet(origin, apiKey, configuration.claudeCode);
    return <div className="grid gap-2 border-t border-t-solid border-fui-divider pt-4">
      <Text size={200} className="text-fui-fg2">
        <Trans components={{ path: <code /> }} i18nKey="apiKeys.configuration.claudeHint" />
      </Text>
      <CodeBlock code={snippet} copyOutcome={clipboard.outcomeFor('agent-snippet-claude')} language="json" onCopy={() => clipboard.copy(snippet, 'agent-snippet-claude')} />
    </div>;
  }
  // Both snippets are one platform's pair -- the config's auth command reads the
  // file the credential snippet writes -- so one choice drives them and each
  // block carries the picker, whichever the reader reaches first.
  const config = buildAgentCodexSnippet(origin, configuration.codex, platform);
  const credential = platform === 'windows' ? codexWindowsCredentialSnippet(apiKey) : codexUnixCredentialSnippet(apiKey);
  const configTag = platform === 'windows' ? 'agent-snippet-codex-windows' : 'agent-snippet-codex-unix';
  const credentialTag = `${configTag}-token`;
  const tabs = <PlatformTabs onChange={onPlatformChange} platform={platform} />;
  return <div className="grid gap-3 border-t border-t-solid border-fui-divider pt-4">
    <Text size={200} className="text-fui-fg2">
      <Trans components={{ path: <code /> }} i18nKey={platform === 'windows' ? 'apiKeys.configuration.codexConfigHintWindows' : 'apiKeys.configuration.codexConfigHint'} />
    </Text>
    <CodeBlock code={config} copyOutcome={clipboard.outcomeFor(configTag)} header={tabs} language="toml" onCopy={() => clipboard.copy(config, configTag)} />
    <Text size={200} className="text-fui-fg2">{t('apiKeys.configuration.codexAuthHint')}</Text>
    <CodeBlock code={credential} copyOutcome={clipboard.outcomeFor(credentialTag)} header={tabs} language={platform === 'windows' ? 'powershell' : 'bash'} onCopy={() => clipboard.copy(credential, credentialTag)} />
  </div>;
}

function AgentConfigurationFields({ agent, configuration, models, onChange }: {
  agent: Agent;
  configuration: AgentSetupConfiguration;
  models: ControlPlaneModel[];
  onChange: (update: (current: AgentSetupConfiguration) => AgentSetupConfiguration) => void;
}) {
  const { t } = useTranslation();
  const patchSection = <K extends 'claudeCode' | 'codex' | 'pi' | 'omp'>(
    key: K,
    patch: Partial<AgentSetupConfiguration[K]>,
  ) => onChange(current => ({ ...current, [key]: { ...current[key], ...patch } }));

  if (agent === 'pi' || agent === 'omp') {
    const connection = configuration[agent];
    const selectedModel = agent === 'pi' && connection.model !== null ? models.find(model => model.id === connection.model) : undefined;
    const thinking = selectedModel ? piThinkingLevelMap(selectedModel.generation?.reasoning, selectedModel.id) : null;
    const levels = thinking === null ? piThinkingLevels : thinking.supported ? piThinkingLevels.filter(level => thinking.map[level] !== null) : [];
    return <div className={FIELD_GRID_CLASS}>
      <Field label={{ children: infoLabelSlot(t('apiKeys.agentSetup.providerName'), t('apiKeys.agentSetup.providerHint')) }}>
        <Input placeholder="floway" value={connection.provider} maxLength={64} onChange={event => patchSection(agent, { provider: event.target.value })} />
      </Field>
      <ModelSelect label={t('apiKeys.agentSetup.defaultModel')} info={t(agent === 'pi' ? 'apiKeys.agentSetup.piModelHint' : 'apiKeys.agentSetup.ompModelHint')} models={models} family={agent} picker="default" value={connection.model} onChange={model => patchSection(agent, { model })} />
      {agent === 'pi' && <Field
        label={{ children: infoLabelSlot(t('apiKeys.agentSetup.defaultThinkingLevel'), thinking?.supported === false ? t('apiKeys.agentSetup.unsupportedThinking') : t('apiKeys.agentSetup.defaultThinkingHint')) }}
      >
        <Dropdown
          disabled={thinking?.supported === false}
          selectedOptions={[configuration.pi.thinkingLevel ?? MODEL_DEFAULT]}
          value={configuration.pi.thinkingLevel ?? t('apiKeys.agentSetup.keepExisting')}
          onOptionSelect={(_, data) => {
            patchSection('pi', { thinkingLevel: data.optionValue === MODEL_DEFAULT ? null : data.optionValue as PiThinkingLevel });
          }}
        >
          <Option value={MODEL_DEFAULT}>{t('apiKeys.agentSetup.keepExisting')}</Option>
          {levels.map(level => <Option key={level} value={level}>{level}</Option>)}
        </Dropdown>
      </Field>}
      <Field label={{ children: infoLabelSlot(t('apiKeys.agentSetup.maxRetries'), t(agent === 'pi' ? 'apiKeys.agentSetup.piMaxRetriesHint' : 'apiKeys.agentSetup.ompMaxRetriesHint')) }}>
        <Input type="number" min={0} step={1} value={connection.retry.enabled === false ? '0' : connection.retry.maxRetries?.toString() ?? ''} placeholder={t('apiKeys.agentSetup.keepExisting')} onChange={event => {
          const maxRetries = event.target.value === '' ? null : Number(event.target.value);
          patchSection(agent, { retry: { enabled: maxRetries === null ? null : maxRetries !== 0, maxRetries } });
        }} />
      </Field>
    </div>;
  }

  if (agent === 'claude') return <div className="grid gap-5">
    <section className={SECTION_STACK_CLASS}>
      <SectionHeader level={3} title={t('apiKeys.agentSetup.modelSelection')} />
      <div className={CLAUDE_MODEL_GRID_CLASS}>
        {CLAUDE_MODEL_PICKERS.map(item => (
          <ModelSelect
            family="claude"
            key={item.picker}
            label={t(item.labelKey)}
            models={models}
            onChange={model => patchSection('claudeCode', { [item.field]: model })}
            picker={item.picker}
            value={configuration.claudeCode[item.field]}
          />
        ))}
        <Field label={t('apiKeys.agentSetup.reasoningEffort')}>
          <Dropdown
            selectedOptions={[configuration.claudeCode.effortLevel ?? MODEL_DEFAULT]}
            value={configuration.claudeCode.effortLevel ?? t('apiKeys.agentSetup.modelDefault')}
            onOptionSelect={(_, data) => {
              const level = claudeEffortLevels.find(candidate => candidate === data.optionValue);
              if (data.optionValue === MODEL_DEFAULT || level !== undefined) {
                patchSection('claudeCode', { effortLevel: level ?? null });
              }
            }}
          >
            <Option value={MODEL_DEFAULT}>{t('apiKeys.agentSetup.modelDefault')}</Option>
            {claudeEffortLevels.map(effort => <Option key={effort} value={effort}>{effort}</Option>)}
          </Dropdown>
        </Field>
      </div>
    </section>
    <section className={SECTION_STACK_CLASS}>
      <SectionHeader level={3} title={t('apiKeys.agentSetup.miscSettings')} />
      {CLAUDE_TOGGLES.map(toggle => (
        <SwitchSetting
          checked={configuration.claudeCode[toggle.field]}
          description={toggle.hintKey ? t(toggle.hintKey) : undefined}
          key={toggle.field}
          label={t(toggle.labelKey)}
          onChange={checked => patchSection('claudeCode', { [toggle.field]: checked })}
        />
      ))}
      <div className={FIELD_GRID_CLASS}>
        <Field label={t('apiKeys.agentSetup.cleanupRetention')}>
          <Dropdown
            selectedOptions={[configuration.claudeCode.cleanupPeriodDays?.toString() ?? MODEL_DEFAULT]}
            value={configuration.claudeCode.cleanupPeriodDays === null ? t('apiKeys.agentSetup.modelDefault') : t('apiKeys.agentSetup.cleanupDays', { count: configuration.claudeCode.cleanupPeriodDays })}
            onOptionSelect={(_, data) => {
              const period = claudeCleanupPeriods.find(candidate => candidate.toString() === data.optionValue);
              if (data.optionValue === MODEL_DEFAULT || period !== undefined) {
                patchSection('claudeCode', { cleanupPeriodDays: period ?? null });
              }
            }}
          >
            <Option value={MODEL_DEFAULT}>{t('apiKeys.agentSetup.modelDefault')}</Option>
            {claudeCleanupPeriods.map(period => (
              <Option key={period} value={String(period)}>{t('apiKeys.agentSetup.cleanupDays', { count: period })}</Option>
            ))}
          </Dropdown>
        </Field>
      </div>
    </section>
  </div>;

  const codexModel = configuration.codex.model
    ? models.find(model => model.id === configuration.codex.model)
    : rankAgentSetupModels(models, { family: 'codex' })[0];
  const codexReasoning = codexModel?.generation?.reasoning;
  const effortOptions = [
    ...(codexReasoning?.can_disable === true ? ['none'] : []),
    ...(codexReasoning?.effort?.supported ?? []),
  ];
  return <section className={SECTION_STACK_CLASS}>
    <SectionHeader level={3} title={t('apiKeys.agentSetup.modelSelection')} />
    <div className={FIELD_GRID_CLASS}>
      <ModelSelect label={t('apiKeys.agentSetup.defaultModel')} models={models} family="codex" picker="default" value={configuration.codex.model} onChange={model => patchSection('codex', { model })} />
      <Field label={t('apiKeys.agentSetup.reasoningEffort')}>
        <Combobox freeform value={configuration.codex.reasoningEffort ?? ''} onChange={event => patchSection('codex', { reasoningEffort: event.target.value === '' ? null : event.target.value })} onOptionSelect={(_, data) => patchSection('codex', { reasoningEffort: data.optionText === '' || data.optionText === undefined ? null : data.optionText })}>
          {effortOptions.map(effort => <Option key={effort}>{effort}</Option>)}
        </Combobox>
      </Field>
    </div>
  </section>;
}

function ModelSelect({ family, info, label, models, onChange, picker, value }: {
  family: 'claude' | 'codex' | 'pi' | 'omp';
  info?: string | undefined;
  label: string;
  models: ControlPlaneModel[];
  onChange: (value: string | null) => void;
  picker: ClaudePicker;
  value: string | null;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const catalog = useMemo(
    () => buildAgentModelOptions(models, family === 'claude' ? { family, picker } : { family }),
    [family, models, picker],
  );
  // A pin the catalog no longer serves resolves to Default: the picker offers
  // what this gateway can serve today, and nothing else is choosable in it.
  const selected = catalog.find(option => option.value === value) ?? null;
  const defaultLabel = t('apiKeys.agentSetup.modelDefault');
  const filtered = useMemo(() => filterModelOptions(catalog, query), [catalog, query]);
  const defaultVisible = query === '' || defaultLabel.toLocaleLowerCase().includes(query.toLocaleLowerCase());

  return <Field label={info === undefined ? label : { children: infoLabelSlot(label, info) }}>
    <Combobox
      emptyMessage={t('apiKeys.agentSetup.noModelMatches')}
      open={open}
      selectedOptions={[selected?.value ?? MODEL_DEFAULT]}
      value={open ? query : selected?.label ?? defaultLabel}
      onBlur={() => { setOpen(false); setQuery(''); }}
      onChange={event => setQuery(event.target.value)}
      onOpenChange={(_, data) => { setOpen(data.open); setQuery(''); }}
      onOptionSelect={(_, data) => {
        if (data.optionValue === MODEL_DEFAULT) onChange(null);
        else if (typeof data.optionValue === 'string' && catalog.some(option => option.value === data.optionValue)) onChange(data.optionValue);
        setOpen(false);
        setQuery('');
      }}
    >
      {defaultVisible && <Option value={MODEL_DEFAULT}>{defaultLabel}</Option>}
      {filtered.map(option => (
        <Option key={option.value} text={option.label} value={option.value}>
          <span className="grid min-w-0">
            <span className="truncate">{option.label}</span>
            {option.label !== option.value && <span className="font-mono text-fui-fg2 truncate">{option.value}</span>}
          </span>
        </Option>
      ))}
    </Combobox>
  </Field>;
}
