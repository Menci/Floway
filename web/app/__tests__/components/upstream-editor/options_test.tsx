import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  UpstreamOptionControl,
  UpstreamOptionsEditor,
} from '../../../src/components/upstream-editor/options';
import {
  isTargetProtocolOptionId,
  type ModelOptionProfile,
} from '../../../src/components/upstream-editor/options-visibility';
import { i18n } from '../../../src/i18n';
import {
  DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  UPSTREAM_OPTION_GROUPS,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type PresetOrStringOptionValue,
  type UpstreamOptionDefaults,
  type UpstreamOptionOverrides,
} from '@floway-dev/upstream-shared';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const ALL_CHAT_PROFILES: readonly ModelOptionProfile[] = [{
  kind: 'generation',
  endpoints: {
    openaiChatCompletions: {},
    openaiResponses: {},
    anthropicMessages: {},
    geminiGenerateContent: {},
  },
}];

const BASE_DEFAULTS: UpstreamOptionDefaults = {
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  forceBreakPrefixCache: false,
  onClientDisconnect: 'cancel',
  instructionRole: 'preserve',
  inlineSystem: 'keep',
  mergeConsecutiveSameRole: false,
  emptyToolsToolChoiceNone: false,
  minMaxTokens: 0,
  budgetToEffortThresholds: DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsContinuousUsageStats: false,
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  openaiChatCompletionsCustomTools: 'shim',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
  openaiResponsesCompaction: 'shim',
  openaiResponsesWebSearch: 'shim',
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCustomTools: 'native',
  openaiResponsesAgentMessages: 'shim',
  openaiResponsesStandaloneToolOutput: 'shim',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStore: 'force-false',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'shim',
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'shim',
  geminiGenerateContentUrlContext: 'shim',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
};

const TRANSLATION_ONLY_OPTION_IDS = new Set([
  'budgetToEffortThresholds',
  'anthropicMessagesFallbackMaxTokens',
]);
const ALL_NATIVE_OPTION_IDS = UPSTREAM_OPTION_IDS.filter(
  id => !isTargetProtocolOptionId(id) && !TRANSLATION_ONLY_OPTION_IDS.has(id),
);
const ALL_NATIVE_COMBOBOX_COUNT = ALL_NATIVE_OPTION_IDS.filter(
  id => UPSTREAM_OPTION_SPECS[id].kind !== 'number',
).length;

function StatefulOptionsEditor({
  defaults = BASE_DEFAULTS,
  inherited,
  initialValue = {},
  modelEfforts,
  modelProfiles = ALL_CHAT_PROFILES,
  onChangeSpy,
  readOnly = false,
  scope = inherited === undefined ? 'upstream' : 'model',
}: {
  defaults?: UpstreamOptionDefaults | null;
  inherited?: UpstreamOptionOverrides;
  initialValue?: UpstreamOptionOverrides;
  modelEfforts?: readonly string[];
  modelProfiles?: readonly ModelOptionProfile[];
  onChangeSpy?: (next: UpstreamOptionOverrides) => void;
  readOnly?: boolean;
  scope?: 'upstream' | 'model';
}) {
  const [value, setValue] = useState<UpstreamOptionOverrides>(initialValue);
  return (
    <OutcomeToastProvider>
      <UpstreamOptionsEditor
        defaults={defaults}
        inherited={inherited}
        modelEfforts={modelEfforts}
        modelProfiles={modelProfiles}
        onChange={next => {
          setValue(next);
          onChangeSpy?.(next);
        }}
        readOnly={readOnly}
        scope={scope}
        value={value}
      />
    </OutcomeToastProvider>
  );
}

describe('UpstreamOptionsEditor', () => {
  it('renders all section headings and option controls with icons and default inherited labels', () => {
    const { container } = renderInApp(<StatefulOptionsEditor />);

    for (const groupId of UPSTREAM_OPTION_GROUPS) {
      expect(screen.getByRole('heading', {
        level: 4,
        name: i18n.t(`upstreams.editor.options.groups.${groupId}`),
      })).toBeTruthy();
    }

    expect(screen.getAllByRole('combobox')).toHaveLength(ALL_NATIVE_COMBOBOX_COUNT);
    expect(container.querySelectorAll('[data-settings-card-icon] svg')).toHaveLength(ALL_NATIVE_OPTION_IDS.length);

    const disableThinkingControl = screen.getByRole('combobox', {
      name: 'OpenAI Chat Completions: Disable reasoning parameter',
    });
    expect(disableThinkingControl.textContent).toContain('reasoning_effort: none (Default)');

    const billingControl = screen.getByRole('combobox', {
      name: 'Anthropic Messages: Remove Claude Code billing attribution',
    });
    expect(billingControl.textContent).toContain('On (Default)');
  });

  it('distinguishes Upstream vs Default inherited sources and commits overrides or clears back to inherit', () => {
    const onChangeSpy = vi.fn();
    renderInApp(
      <StatefulOptionsEditor
        inherited={{
          openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
          stripPromptCacheKey: true,
        }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const disableThinkingControl = screen.getByRole('combobox', {
      name: 'OpenAI Chat Completions: Disable reasoning parameter',
    });
    expect(disableThinkingControl.textContent).toContain('thinking: disabled (Upstream)');

    const cacheKeyControl = screen.getByRole('combobox', { name: 'General: Remove prompt cache key' });
    expect(cacheKeyControl.textContent).toContain('On (Upstream)');

    const compactionControl = screen.getByRole('combobox', { name: 'OpenAI Responses: Context compaction' });
    expect(compactionControl.textContent).toContain('Floway handled (Default)');

    // Pinning the same value as inherited still stores an explicit override.
    fireEvent.click(disableThinkingControl);
    fireEvent.click(screen.getByRole('option', { name: 'thinking: disabled' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
    });
    expect(disableThinkingControl.textContent).toBe('thinking: disabled');

    // Selecting the inherited option removes the override key.
    fireEvent.click(disableThinkingControl);
    fireEvent.click(screen.getByRole('option', { name: 'thinking: disabled (Upstream)' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({});
    expect(disableThinkingControl.textContent).toContain('thinking: disabled (Upstream)');
  });

  it('opens detailed technical explanations via the info button and respects readOnly', () => {
    const onChangeSpy = vi.fn();
    renderInApp(<StatefulOptionsEditor onChangeSpy={onChangeSpy} readOnly />);

    const infoButton = screen.getByRole('button', { name: 'Details for Strict field filter' });
    fireEvent.click(infoButton);
    expect(screen.getByText(/422 extra_forbidden/)).toBeTruthy();

    const whitelistControl = screen.getByRole('combobox', {
      name: 'OpenAI Chat Completions: Strict field filter',
    });
    expect(whitelistControl.getAttribute('aria-readonly')).toBe('true');
    fireEvent.click(whitelistControl);
    expect(screen.queryByRole('option', { name: 'Mistral' })).toBeNull();
    expect(onChangeSpy).not.toHaveBeenCalled();
  });

  it('displays localized defaultUnavailable labels when defaults are null while preserving upstream inherited overrides', () => {
    const onChangeSpy = vi.fn();
    renderInApp(
      <StatefulOptionsEditor
        defaults={null}
        inherited={{ openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled' }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const unavailableLabel = i18n.t('upstreams.editor.options.defaultUnavailable');
    const disableThinkingControl = screen.getByRole('combobox', {
      name: 'OpenAI Chat Completions: Disable reasoning parameter',
    });
    expect(disableThinkingControl.textContent).toContain('thinking: disabled (Upstream)');

    const cacheKeyControl = screen.getByRole('combobox', { name: 'General: Remove prompt cache key' });
    expect(cacheKeyControl.textContent).toContain(unavailableLabel);

    const effortControl = screen.getByRole('combobox', {
      name: 'OpenAI Responses: Codex persistent mode mapping',
    }) as HTMLInputElement;
    expect(effortControl.placeholder).toBe(unavailableLabel);

    fireEvent.click(cacheKeyControl);
    fireEvent.click(screen.getByRole('option', { name: 'On' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({ stripPromptCacheKey: true });

    fireEvent.click(cacheKeyControl);
    fireEvent.click(screen.getByRole('option', { name: unavailableLabel }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({});
  });

  it('filters options by search query and override state, showing an empty state with reset action', () => {
    renderInApp(
      <StatefulOptionsEditor
        initialValue={{ stripPromptCacheKey: true }}
      />,
    );

    const search = screen.getByRole('textbox', { name: 'Search options' }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'billing' } });
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.getByRole('combobox', {
      name: 'Anthropic Messages: Remove Claude Code billing attribution',
    })).toBeTruthy();

    fireEvent.change(search, { target: { value: '' } });

    const onlyOverridden = screen.getByRole('button', { name: 'Only overridden (1)' });
    fireEvent.click(onlyOverridden);
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.getByRole('combobox', { name: 'General: Remove prompt cache key' })).toBeTruthy();

    fireEvent.change(search, { target: { value: 'nonexistent-option-xyz' } });

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search.value).toBe('');
    expect(screen.getAllByRole('combobox')).toHaveLength(ALL_NATIVE_COMBOBOX_COUNT);
  });

  it('applies and clears OpenAI Chat Completions vendor presets via the section header menu', () => {
    const onChangeSpy = vi.fn();
    renderInApp(
      <StatefulOptionsEditor
        inherited={{ openaiChatCompletionsStrictFieldWhitelist: 'mistral' }}
        onChangeSpy={onChangeSpy}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Apply preset' });
    fireEvent.click(trigger);

    expect(screen.getByRole('menuitemradio', { name: 'Standard OpenAI' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('menuitem', { name: 'Clear these 5 overrides' })).toBeNull();

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'DeepSeek' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'downgrade-json-object',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    });

    fireEvent.click(trigger);
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: i18n.t('upstreams.editor.options.presets.items.qwen') }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    });

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Mistral' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'mistral',
    });

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: i18n.t('upstreams.editor.options.presets.items.vllm') }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: true,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    });

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Standard OpenAI' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    });

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear these 5 overrides' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({});
    expect(screen.getByRole('combobox', {
      name: 'OpenAI Chat Completions: Strict field filter',
    }).textContent).toContain('Mistral (Upstream)');
  });

  it('hides inapplicable sections on non-chat models such as embeddings', () => {
    renderInApp(
      <StatefulOptionsEditor
        modelProfiles={[{ kind: 'embedding', endpoints: { openaiEmbeddings: {} } }]}
      />,
    );

    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.getByRole('combobox', { name: 'General: On client disconnect' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Apply preset' })).toBeNull();
  });

  it('shows dynamic target-protocol selectors only for non-native protocols with >= 2 enabled targets', () => {
    const onChangeSpy = vi.fn();
    renderInApp(
      <StatefulOptionsEditor
        inherited={{ anthropicMessagesTargetProtocol: 'openaiChatCompletions' }}
        modelProfiles={[{
          kind: 'generation',
          endpoints: { openaiChatCompletions: {}, openaiResponses: {} },
        }]}
        onChangeSpy={onChangeSpy}
      />,
    );

    const anthropicTarget = screen.getByRole('combobox', { name: 'Anthropic Messages: Upstream protocol' });
    expect(anthropicTarget.textContent).toContain('OpenAI Chat Completions (Upstream)');
    expect(screen.getAllByText(i18n.t('upstreams.editor.options.entries.anthropicMessagesTargetProtocol.description.model')).length).toBeGreaterThan(0);

    fireEvent.click(anthropicTarget);
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual([
      'OpenAI Chat Completions (Upstream)',
      'OpenAI Chat Completions',
      'OpenAI Responses',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI Responses' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({ anthropicMessagesTargetProtocol: 'openaiResponses' });
  });

  it('always displays Auto (Default) and upstream-scoped copy at upstream scope even when models share a single default target', () => {
    renderInApp(
      <StatefulOptionsEditor
        modelProfiles={[
          { kind: 'generation', endpoints: { openaiChatCompletions: {}, openaiResponses: {} } },
        ]}
        scope="upstream"
      />,
    );

    const anthropicTarget = screen.getByRole('combobox', { name: 'Anthropic Messages: Upstream protocol' });
    expect(anthropicTarget.textContent).toContain('Auto (Default)');
    expect(screen.getAllByText(i18n.t('upstreams.editor.options.entries.anthropicMessagesTargetProtocol.description.upstream')).length).toBeGreaterThan(0);
  });
});

describe('UpstreamOptionControl input kinds', () => {
  it('handles number and string specs with inherited placeholders, validation, and empty-to-inherit', () => {
    const numberChanges: Array<boolean | number | string | PresetOrStringOptionValue | undefined> = [];
    function NumberHarness() {
      const [val, setVal] = useState<boolean | number | string | PresetOrStringOptionValue | undefined>(undefined);
      return (
        <UpstreamOptionControl
          ariaLabel="General: Max retries"
          onChange={next => {
            setVal(next);
            numberChanges.push(next);
          }}
          parent={{ value: 3, source: 'upstream' }}
          spec={{ kind: 'number', integer: true, min: 0, max: 10, group: 'general' }}
          value={val}
        />
      );
    }

    renderInApp(<NumberHarness />);
    const input = screen.getByRole('textbox', { name: 'General: Max retries' }) as HTMLInputElement;
    expect(input.placeholder).toBe('3 (Upstream)');
    expect(input.value).toBe('');

    fireEvent.change(input, { target: { value: '5' } });
    expect(numberChanges.at(-1)).toBe(5);
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(input, { target: { value: '99' } });
    expect(numberChanges.at(-1)).toBe(5);
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid value');

    fireEvent.change(input, { target: { value: '' } });
    expect(numberChanges.at(-1)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('commits string overrides and reverts to inherit when cleared', () => {
    const stringChanges: Array<boolean | number | string | PresetOrStringOptionValue | undefined> = [];
    function StringHarness() {
      const [val, setVal] = useState<boolean | number | string | PresetOrStringOptionValue | undefined>(undefined);
      return (
        <UpstreamOptionControl
          ariaLabel="General: Tag"
          onChange={next => {
            setVal(next);
            stringChanges.push(next);
          }}
          parent={{ value: 'auto', source: 'default' }}
          spec={{ kind: 'string', minLength: 2, group: 'general' }}
          value={val}
        />
      );
    }

    renderInApp(<StringHarness />);
    const input = screen.getByRole('textbox', { name: 'General: Tag' }) as HTMLInputElement;
    expect(input.placeholder).toBe('auto (Default)');

    fireEvent.change(input, { target: { value: 'x' } });
    expect(stringChanges).toHaveLength(0);
    expect(screen.getByRole('alert')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'custom' } });
    expect(stringChanges.at(-1)).toBe('custom');
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(input, { target: { value: '' } });
    expect(stringChanges.at(-1)).toBeUndefined();
  });

  it('uses defaultUnavailable placeholder for input controls when parent is null', () => {
    renderInApp(
      <UpstreamOptionControl
        ariaLabel="General: Tag"
        onChange={() => {}}
        parent={null}
        spec={{ kind: 'string', minLength: 2, group: 'general' }}
        value={undefined}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'General: Tag' }) as HTMLInputElement;
    expect(input.placeholder).toBe(i18n.t('upstreams.editor.options.defaultUnavailable'));
  });

  it('renders persistent effort combobox with presets only at upstream level and model efforts in monospace at model level', () => {
    const upstreamSpy = vi.fn();
    const { unmount } = renderInApp(<StatefulOptionsEditor onChangeSpy={upstreamSpy} />);

    const upstreamControl = screen.getByRole('combobox', {
      name: 'OpenAI Responses: Codex persistent mode mapping',
    }) as HTMLInputElement;
    expect(upstreamControl.placeholder).toBe('Disabled (Default)');
    expect(upstreamControl.value).toBe('');
    expect(upstreamControl.closest('.fui-Combobox')?.className).not.toContain('font-mono');

    fireEvent.click(upstreamControl);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'Disabled (Default)',
      'Disabled',
      'Native',
      'Highest thinking effort',
    ]);

    fireEvent.click(screen.getByRole('option', { name: 'Highest thinking effort' }));
    expect(upstreamSpy).toHaveBeenLastCalledWith({ openaiResponsesPersistentEffort: { preset: 'highest' } });
    expect(upstreamControl.placeholder).toBe('Highest thinking effort');
    expect(upstreamControl.value).toBe('');
    expect(upstreamControl.closest('.fui-Combobox')?.className).not.toContain('font-mono');

    // Typing a literal effort (even one sharing a preset key like "default") emits a tagged value in monospace.
    fireEvent.change(upstreamControl, { target: { value: 'default' } });
    fireEvent.blur(upstreamControl);
    expect(upstreamSpy).toHaveBeenLastCalledWith({ openaiResponsesPersistentEffort: { value: 'default' } });
    expect(upstreamControl.value).toBe('default');
    expect(upstreamControl.closest('.fui-Combobox')?.className).toContain('font-mono');

    // Clearing reverts to inherit.
    fireEvent.change(upstreamControl, { target: { value: '' } });
    expect(upstreamSpy).toHaveBeenLastCalledWith({});
    expect(upstreamControl.placeholder).toBe('Disabled (Default)');
    unmount();

    const modelSpy = vi.fn();
    renderInApp(
      <StatefulOptionsEditor
        inherited={{ openaiResponsesPersistentEffort: { preset: 'highest' } }}
        modelEfforts={['low', 'default', 'xhigh']}
        onChangeSpy={modelSpy}
      />,
    );
    const modelControl = screen.getByRole('combobox', {
      name: 'OpenAI Responses: Codex persistent mode mapping',
    }) as HTMLInputElement;
    expect(modelControl.placeholder).toBe('Highest thinking effort (Upstream)');

    fireEvent.click(modelControl);
    const options = screen.getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual([
      'Highest thinking effort (Upstream)',
      'Disabled',
      'Native',
      'Highest thinking effort',
      'low',
      'default',
      'xhigh',
    ]);
    expect(options[5]?.querySelector('.font-mono')?.textContent).toBe('default');

    fireEvent.click(screen.getByRole('option', { name: 'default' }));
    expect(modelSpy).toHaveBeenLastCalledWith({ openaiResponsesPersistentEffort: { value: 'default' } });
    expect(modelControl.value).toBe('default');
    expect(modelControl.closest('.fui-Combobox')?.className).toContain('font-mono');
  });

  it('commits instructionRole user option from the Messages & Tools selector', () => {
    const onChangeSpy = vi.fn();
    renderInApp(<StatefulOptionsEditor onChangeSpy={onChangeSpy} />);

    const roleControl = screen.getByRole('combobox', {
      name: 'Messages & tools: Instruction message role',
    });
    fireEvent.click(roleControl);
    fireEvent.click(screen.getByRole('option', { name: 'Rewrite all → user' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({ instructionRole: 'user' });
    expect(roleControl.textContent).toBe('Rewrite all → user');
  });

  it('renders minMaxTokens with No minimum default placeholder and validates integer input', () => {
    const onChangeSpy = vi.fn();
    renderInApp(<StatefulOptionsEditor onChangeSpy={onChangeSpy} />);

    const input = screen.getByRole('textbox', {
      name: 'Messages & tools: Minimum output token limit',
    }) as HTMLInputElement;
    expect(input.placeholder).toBe('No minimum (Default)');

    fireEvent.change(input, { target: { value: '1.5' } });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(onChangeSpy).not.toHaveBeenCalled();
  });

  it('renders BudgetToEffortExpander when budget-to-effort translation is active and enforces strict threshold ordering', () => {
    const onChangeSpy = vi.fn();
    const chatOnlyProfiles: readonly ModelOptionProfile[] = [{
      kind: 'generation',
      endpoints: { openaiChatCompletions: {} },
    }];
    renderInApp(
      <StatefulOptionsEditor
        modelProfiles={chatOnlyProfiles}
        onChangeSpy={onChangeSpy}
      />,
    );

    const selector = screen.getByRole('combobox', {
      name: 'Messages & tools: Thinking budget to effort mapping',
    });
    expect(selector.textContent).toBe('Standard (Default)');

    fireEvent.click(selector);
    fireEvent.click(screen.getByRole('option', { name: 'Custom' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      budgetToEffortThresholds: { lowMax: 2048, mediumMax: 8192, highMax: 32768 },
    });

    const lowInput = screen.getByRole('textbox', { name: 'Maximum budget for low effort' }) as HTMLInputElement;
    expect(lowInput.value).toBe('2048');

    // Valid edit commits immediately.
    fireEvent.change(lowInput, { target: { value: '1024' } });
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      budgetToEffortThresholds: { lowMax: 1024, mediumMax: 8192, highMax: 32768 },
    });

    // Violating lowMax < mediumMax displays one single boundary error on lowMax and does not commit invalid thresholds.
    fireEvent.change(lowInput, { target: { value: '9000' } });
    expect(screen.getAllByRole('alert').map(el => el.textContent)).toEqual([
      i18n.t('upstreams.editor.options.entries.budgetToEffortThresholds.lowOrderError'),
    ]);
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      budgetToEffortThresholds: { lowMax: 1024, mediumMax: 8192, highMax: 32768 },
    });

    // Switching back to inherited clears the override.
    fireEvent.click(selector);
    fireEvent.click(screen.getByRole('option', { name: 'Standard (Default)' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({});

    // Reopening Custom after cancelling an invalid draft restores clean defaults with no lingering validation alert.
    fireEvent.click(selector);
    fireEvent.click(screen.getByRole('option', { name: 'Custom' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      budgetToEffortThresholds: { lowMax: 2048, mediumMax: 8192, highMax: 32768 },
    });
    expect((screen.getByRole('textbox', { name: 'Maximum budget for low effort' }) as HTMLInputElement).value).toBe('2048');
    expect(screen.queryAllByRole('alert')).toEqual([]);
  });

  it('keeps inherited upstream custom thresholds read-only at model scope until switched to Custom', () => {
    const chatOnlyProfiles: readonly ModelOptionProfile[] = [{
      kind: 'generation',
      endpoints: { openaiChatCompletions: {} },
    }];
    renderInApp(
      <StatefulOptionsEditor
        inherited={{ budgetToEffortThresholds: { lowMax: 1000, mediumMax: 4000, highMax: 16000 } }}
        modelProfiles={chatOnlyProfiles}
      />,
    );

    const selector = screen.getByRole('combobox', {
      name: 'Messages & tools: Thinking budget to effort mapping',
    });
    expect(selector.textContent).toBe('Custom (Upstream)');

    // Expand to inspect upstream custom thresholds; inputs are read-only while inheriting.
    fireEvent.click(screen.getByRole('button', { name: /^Thinking budget to effort mapping/, expanded: false }));
    const lowInput = screen.getByRole('textbox', { name: 'Maximum budget for low effort' }) as HTMLInputElement;
    expect(lowInput.readOnly).toBe(true);
    expect(lowInput.value).toBe('1000');
    expect(lowInput.placeholder).toBe('1000');
  });

  it('wires anthropicMessagesFallbackMaxTokens suggestions and displays Field alert on invalid input', () => {
    const onChangeSpy = vi.fn();
    const anthropicOnlyProfiles: readonly ModelOptionProfile[] = [{
      kind: 'generation',
      endpoints: { anthropicMessages: {} },
    }];
    renderInApp(
      <StatefulOptionsEditor
        modelProfiles={anthropicOnlyProfiles}
        onChangeSpy={onChangeSpy}
      />,
    );

    const combobox = screen.getByRole('combobox', {
      name: 'Anthropic Messages: Cross-protocol fallback max_tokens',
    }) as HTMLInputElement;

    fireEvent.click(combobox);
    fireEvent.click(screen.getByRole('option', { name: '16384' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({ anthropicMessagesFallbackMaxTokens: { value: '16384' } });

    fireEvent.change(combobox, { target: { value: '123abc' } });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(onChangeSpy).toHaveBeenLastCalledWith({ anthropicMessagesFallbackMaxTokens: { value: '16384' } });

    // Cancelling back to inherited clears the invalid draft, and reopening a suggestion commits cleanly.
    fireEvent.click(combobox);
    fireEvent.click(screen.getByRole('option', { name: 'Model limit (Default)' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({});
    expect(combobox.value).toBe('');
    expect(combobox.placeholder).toBe('Model limit (Default)');
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(combobox);
    fireEvent.click(screen.getByRole('option', { name: '32768' }));
    expect(onChangeSpy).toHaveBeenLastCalledWith({ anthropicMessagesFallbackMaxTokens: { value: '32768' } });
    expect(combobox.value).toBe('32768');
  });
});
