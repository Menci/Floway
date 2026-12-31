import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  ClientSettingsCards,
  modelCatalogPreviewFromResult,
  type ModelCatalogPreview,
} from '../../../src/components/client-settings/cards';
import {
  hasInvalidClientSettingsDraft,
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from '../../../src/components/client-settings/draft';
import { i18n, setLanguage } from '../../../src/i18n';
import { catalogModel } from '../../api/model-fixture';
import {
  resolveClientSettings,
  type ClientSettingsLayers,
  type ClientSettingsOverrideScope,
  type ClientSettingsOverrides,
} from '@floway-dev/gateway-contracts';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(async () => {
  await setLanguage('en');
});

const renderCards = ({
  initial = {},
  modelsPreview,
  parentLayers = {},
  savedEffectiveOpenAIResponsesRetentionSeconds = null,
  scope = 'key',
}: {
  initial?: ClientSettingsOverrides;
  modelsPreview?: ModelCatalogPreview;
  parentLayers?: ClientSettingsLayers;
  savedEffectiveOpenAIResponsesRetentionSeconds?: number | null;
  scope?: ClientSettingsOverrideScope;
} = {}) => {
  let latestDraft: ClientSettingsDraft = { ...initial };

  function Host() {
    const [draft, setDraft] = useState<ClientSettingsDraft>(() => ({ ...initial }));
    return (
      <ClientSettingsCards
        disabled={false}
        modelsPreview={modelsPreview}
        onChange={next => {
          latestDraft = next;
          setDraft(next);
        }}
        parent={resolveClientSettings(parentLayers)}
        savedEffectiveOpenAIResponsesRetentionSeconds={savedEffectiveOpenAIResponsesRetentionSeconds}
        scope={scope}
        value={draft}
      />
    );
  }

  const view = renderInApp(
    <OutcomeToastProvider>
      <Host />
    </OutcomeToastProvider>,
  );
  return { view, getDraft: () => latestDraft };
};

const typeRetention = (input: HTMLInputElement, text: string) => {
  input.setSelectionRange(0, input.value.length);
  fireEvent.keyDown(input, { key: 'Unidentified' });
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  fireEvent.input(input);
};

describe('ClientSettingsCards', () => {
  it('renders the client settings in the required order with inherited origin labels', async () => {
    const { view, getDraft } = renderCards({
      parentLayers: {
        global: {
          randomizeUpstreams: true,
          openaiResponsesRetentionSeconds: 7 * 86400,
          openaiResponsesPingKeepAlive: true,
        },
        user: { earlyStreamResponse: { mode: 'all', value: false } },
      },
      scope: 'key',
    });

    const comboboxes = view.getAllByRole('combobox');
    expect(comboboxes.map(el => el.getAttribute('aria-label'))).toEqual([
      i18n.t('settings.client.randomizeUpstreams.title'),
      i18n.t('settings.client.openaiResponsesRetention.title'),
      i18n.t('settings.client.earlyStreamResponse.title'),
      i18n.t('settings.client.streamItemSerialization.title'),
      i18n.t('settings.client.openaiResponsesPingKeepAlive.title'),
      i18n.t('settings.client.anthropicMessagesCacheTtl.title'),
      i18n.t('settings.client.anthropicMessagesSafeguards.title'),
      i18n.t('settings.client.codexAutoApproval.title'),
      i18n.t('settings.client.openaiChatCompletionsReasoning.title'),
      i18n.t('settings.client.openaiChatCompletionsReasoning.textField.title'),
      i18n.t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.title'),
      i18n.t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.title'),
    ]);

    expect(comboboxes[0]!.textContent).toContain('On (Global)');
    expect((comboboxes[1] as HTMLInputElement).value).toBe('');
    expect((comboboxes[1] as HTMLInputElement).placeholder).toBe('7 days (Global)');
    expect(comboboxes[2]!.textContent).toContain('Off (User)');
    expect(comboboxes[3]!.textContent).toContain('Auto (Default)');
    expect(comboboxes[4]!.textContent).toContain('On (Global)');
    expect(comboboxes[5]!.textContent).toContain('Off (Default)');
    expect(comboboxes[6]!.textContent).toContain('Off (Default)');
    expect(comboboxes[7]!.textContent).toContain('Auto (Default)');
    expect(comboboxes[8]!.textContent).toContain('OpenRouter / Cline (Default)');
    expect(comboboxes[9]!.textContent).toContain('reasoning_text (Default)');
    expect(comboboxes[10]!.textContent).toContain('reasoning_details (Default)');
    expect(comboboxes[11]!.textContent).toContain('Off (Default)');

    fireEvent.click(comboboxes[4]!);
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ openaiResponsesPingKeepAlive: false });

    fireEvent.click(comboboxes[4]!);
    fireEvent.click(await screen.findByRole('option', { name: 'On (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
  });

  it('inherits uniform parent value per protocol when switching to Per protocol (User uniform Off)', async () => {
    const { getDraft } = renderCards({
      parentLayers: {
        global: { earlyStreamResponse: { mode: 'all', value: true } },
        user: { earlyStreamResponse: { mode: 'all', value: false } },
      },
      scope: 'key',
    });

    const top = screen.getByRole('combobox', { name: i18n.t('settings.client.earlyStreamResponse.title') });
    expect(top.textContent).toContain('Off (User)');
    expect(screen.queryByRole('button', { name: i18n.t('settings.client.earlyStreamResponse.title') })).toBeNull();

    fireEvent.click(top);
    fireEvent.click(await screen.findByRole('option', { name: 'Per protocol' }));

    const disclosure = screen.getByRole('button', { name: i18n.t('settings.client.earlyStreamResponse.title') });
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');

    const responsesCombo = screen.getByRole('combobox', { name: /OpenAI Responses$/ });
    const anthropicCombo = screen.getByRole('combobox', { name: /Anthropic Messages$/ });
    expect(responsesCombo.textContent).toContain('Off (User)');
    expect(anthropicCombo.textContent).toContain('Off (User)');

    expect(toClientSettingsOverrides(getDraft())).toEqual({});
  });

  it('becomes expandable when inheriting Per protocol from Global and preserves true per-protocol origin', async () => {
    const { getDraft } = renderCards({
      parentLayers: {
        global: { earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } } },
      },
      scope: 'key',
    });

    const top = screen.getByRole('combobox', { name: i18n.t('settings.client.earlyStreamResponse.title') });
    expect(top.textContent).toContain('Per protocol (Global)');

    const disclosure = screen.getByRole('button', { name: i18n.t('settings.client.earlyStreamResponse.title') });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');

    const responsesCombo = screen.getByRole('combobox', { name: /OpenAI Responses$/ });
    const anthropicCombo = screen.getByRole('combobox', { name: /Anthropic Messages$/ });
    expect(responsesCombo.textContent).toContain('On (Global)');
    expect(anthropicCombo.textContent).toContain('Off (Default)');

    fireEvent.click(anthropicCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'On' }));

    expect(top.textContent).toContain('Per protocol');
    expect(top.textContent).not.toContain('Global');
    expect(responsesCombo.textContent).toContain('On (Global)');
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
    });
  });

  it('supports inherited placeholder, explicit Off, custom days, clearing back to inherit, and shrink warnings on retention', async () => {
    const { getDraft } = renderCards({
      parentLayers: {
        global: { openaiResponsesRetentionSeconds: 30 * 86400 },
      },
      savedEffectiveOpenAIResponsesRetentionSeconds: 30 * 86400,
      scope: 'key',
    });

    const input = screen.getByRole('combobox', {
      name: i18n.t('settings.client.openaiResponsesRetention.title'),
    }) as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('30 days (Global)');

    typeRetention(input, '7');
    expect(toClientSettingsOverrides(getDraft())).toEqual({ openaiResponsesRetentionSeconds: 7 * 86400 });
    expect(screen.getByText(i18n.t('settings.client.openaiResponsesRetention.warnings.key.shrink'))).toBeTruthy();

    fireEvent.click(input);
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('settings.client.openaiResponsesRetention.offPersist') }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ openaiResponsesRetentionSeconds: 0 });
    expect(screen.getByText(i18n.t('settings.client.openaiResponsesRetention.warnings.key.disable'))).toBeTruthy();

    typeRetention(input, '');
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
    expect(screen.queryByText(i18n.t('settings.client.openaiResponsesRetention.warnings.key.disable'))).toBeNull();

    typeRetention(input, '12h');
    expect(getDraft().openaiResponsesRetentionSeconds).toBe('invalid');
    expect(screen.getByRole('alert').textContent).toBe(i18n.t('ui.retention.invalid'));
  });

  // The inherited label is the value the row resolves to rather than a hint,
  // so it takes the fill the field gives its own text. Every select beside it
  // already shows the same string that way.
  it('states the inherited retention value in the fill the field gives its own text', () => {
    renderCards({
      parentLayers: { global: { openaiResponsesRetentionSeconds: 30 * 86400 } },
      scope: 'key',
    });

    const input = screen.getByRole('combobox', {
      name: i18n.t('settings.client.openaiResponsesRetention.title'),
    }) as HTMLInputElement;
    expect((input.closest('.fui-Combobox') as HTMLElement).style.getPropertyValue('--floway-select-placeholder'))
      .toBe('var(--winui-text-fill-primary)');
  });

  it('shows inherited streamItemSerialization origin and supports overriding or reverting to inherit', async () => {
    const { getDraft } = renderCards({
      parentLayers: {
        global: { streamItemSerialization: 'always' },
      },
      scope: 'key',
    });

    const combo = screen.getByRole('combobox', {
      name: i18n.t('settings.client.streamItemSerialization.title'),
    });
    expect(combo.textContent).toContain('Always (Global)');

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: 'Auto' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ streamItemSerialization: 'auto' });

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: 'Always' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ streamItemSerialization: 'always' });

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: 'Always (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
  });

  it('shows inherited Anthropic Messages cache TTL origin and supports overriding or reverting to inherit', async () => {
    const { getDraft } = renderCards({
      parentLayers: {
        global: { anthropicMessagesCacheTtl: '1h' },
      },
      scope: 'key',
    });

    const combo = screen.getByRole('combobox', {
      name: i18n.t('settings.client.anthropicMessagesCacheTtl.title'),
    });
    expect(combo.textContent).toContain('1 hour (Global)');

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: '5 minutes' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ anthropicMessagesCacheTtl: '5m' });

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ anthropicMessagesCacheTtl: 'off' });

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole('option', { name: '1 hour (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
  });

  it('defaults to Auto, seeds codex-auto-review and auto-expands on Custom, and supports multi-level edits', async () => {
    const { getDraft } = renderCards({
      modelsPreview: {
        status: 'ready',
        models: [catalogModel('gpt-5.6-luna'), catalogModel('codex-auto-review')],
      },
      parentLayers: {
        global: { codexAutoApprovalModels: ['codex-auto-review'] },
      },
      scope: 'user',
    });

    const modeSelect = screen.getByRole('combobox', { name: i18n.t('settings.client.codexAutoApproval.title') });
    expect(modeSelect.textContent).toContain('Custom (Global)');

    // Expand to inspect inherited rules and live matched model preview.
    const disclosure = screen.getByRole('button', { name: i18n.t('settings.client.codexAutoApproval.title') });
    fireEvent.click(disclosure);
    expect(screen.getByRole('status').textContent).toContain('codex-auto-review');

    // Typing into the auto-appended trailing blank row promotes it into a real rule
    // without remounting the input, and appends a fresh blank row below it.
    const trailing = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 2' });
    expect(trailing.value).toBe('');
    fireEvent.change(trailing, { target: { value: '[' } });
    expect(screen.getByRole('textbox', { name: 'Rule 2' })).toBe(trailing);
    expect(hasInvalidClientSettingsDraft(getDraft())).toBe(true);
    expect(screen.getByText(i18n.t('settings.client.modelPatterns.invalidRegex'))).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 3' }).value).toBe('');

    fireEvent.change(trailing, { target: { value: 'gpt-.*-luna' } });
    expect(hasInvalidClientSettingsDraft(getDraft())).toBe(false);
    expect(document.querySelector('.token.quantifier')?.textContent).toBe('*');

    // Reorder rule 2 above rule 1 via keyboard chord and observe matched slug update.
    const grip = screen.getByRole('button', { name: 'Reorder rule 2' });
    grip.focus();
    fireEvent.keyDown(grip, { key: 'ArrowUp', altKey: true, shiftKey: true });
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
    });
    expect(screen.getByRole('status').textContent).toContain('gpt-5.6-luna');

    // Clearing the final rule collapses it back into the trailing blank row without duplicating empty inputs.
    fireEvent.change(screen.getByRole('textbox', { name: 'Rule 2' }), { target: { value: '' } });
    expect(toClientSettingsOverrides(getDraft())).toEqual({ codexAutoApprovalModels: ['gpt-.*-luna'] });
    expect(screen.queryByRole('textbox', { name: 'Rule 3' })).toBeNull();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 2' }).value).toBe('');

    // Reverting an implicitly forked rule list back to the parent's list snaps back to Inherit.
    fireEvent.change(screen.getByRole('textbox', { name: 'Rule 1' }), { target: { value: 'codex-auto-review' } });
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
    expect(modeSelect.textContent).toContain('Custom (Global)');

    // Explicitly selecting Custom from the dropdown pins the override even when edited back to the parent's list.
    fireEvent.click(modeSelect);
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('settings.client.modelPatterns.custom') }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ codexAutoApprovalModels: ['codex-auto-review'] });
    expect(modeSelect.textContent).toBe(i18n.t('settings.client.modelPatterns.custom'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Rule 1' }), { target: { value: 'gpt-.*-luna' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Rule 1' }), { target: { value: 'codex-auto-review' } });
    expect(toClientSettingsOverrides(getDraft())).toEqual({ codexAutoApprovalModels: ['codex-auto-review'] });
    expect(modeSelect.textContent).toBe(i18n.t('settings.client.modelPatterns.custom'));

    // Switching to Auto stores [] and collapses to a plain SettingsCard.
    fireEvent.click(modeSelect);
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('settings.client.codexAutoApproval.auto') }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ codexAutoApprovalModels: [] });
    expect(screen.queryByRole('button', { name: i18n.t('settings.client.codexAutoApproval.title') })).toBeNull();

    // Switching from Auto to Custom seeds codex-auto-review, auto-expands, and shows the trailing blank row.
    fireEvent.click(screen.getByRole('combobox', { name: i18n.t('settings.client.codexAutoApproval.title') }));
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('settings.client.modelPatterns.custom') }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ codexAutoApprovalModels: ['codex-auto-review'] });
    const reopened = screen.getByRole('button', { name: i18n.t('settings.client.codexAutoApproval.title') });
    expect(reopened.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 1' }).value).toBe('codex-auto-review');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 2' }).value).toBe('');
    expect(screen.getByRole('button', { name: i18n.t('settings.client.modelPatterns.rulesHintLabel') })).toBeTruthy();
  });

  it('supports Anthropic Messages safeguards classifier fallback list with blank Custom seed and multi-model preview', async () => {
    const { getDraft } = renderCards({
      modelsPreview: {
        status: 'ready',
        models: [
          catalogModel('guard-decision', { kind: 'decision', endpoints: { decision: {} } }),
          catalogModel('claude-haiku-4-5'),
          catalogModel('claude-haiku-3-5'),
          catalogModel('claude-sonnet-4-6'),
          catalogModel('claude-opus-4-6'),
        ],
      },
      scope: 'global',
    });

    const modeSelect = screen.getByRole('combobox', {
      name: i18n.t('settings.client.anthropicMessagesSafeguards.title'),
    });
    expect(modeSelect.textContent).toContain('Off (Default)');
    fireEvent.click(modeSelect);
    expect(await screen.findByRole('option', { name: i18n.t('settings.client.anthropicMessagesSafeguards.off') })).toBeTruthy();
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('settings.client.modelPatterns.custom') }));
    expect(hasInvalidClientSettingsDraft(getDraft())).toBe(true);
    const rule1 = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 1' });
    expect(rule1.value).toBe('');
    expect(screen.queryByRole('textbox', { name: 'Rule 2' })).toBeNull();

    fireEvent.blur(rule1);
    expect(screen.getByText(i18n.t('settings.client.modelPatterns.required'))).toBeTruthy();

    fireEvent.change(rule1, { target: { value: 'does-not-match-.*' } });
    expect(screen.getByRole('status').textContent).toBe(i18n.t('settings.client.anthropicMessagesSafeguards.noMatch'));

    fireEvent.change(rule1, { target: { value: 'guard-.*' } });
    expect(hasInvalidClientSettingsDraft(getDraft())).toBe(false);

    const rule2 = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 2' });
    fireEvent.change(rule2, { target: { value: 'claude-.*' } });
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      anthropicMessagesSafeguardsModels: ['guard-.*', 'claude-.*'],
    });
    expect(screen.getByRole('status').textContent).toBe('Fallback order: guard-decision, claude-haiku-4-5, claude-haiku-3-5 (+2 more)');
  });

  it('filters eligible catalog models separately for Codex auto-approval (listed chat only) and Anthropic safeguards (decision + chat including unlisted)', () => {
    const modelsPreview = modelCatalogPreviewFromResult({
      data: {
        data: [
          catalogModel('guard-decision', { kind: 'decision', endpoints: { decision: {} } }),
          catalogModel('unlisted-decision', { kind: 'decision', endpoints: { decision: {} }, unlisted: true }),
          catalogModel('unlisted-chat', { unlisted: true }),
          catalogModel('image-only-output', {
            endpoints: { geminiGenerateContent: {} },
            generation: { modalities: { input: ['text'], output: ['image'] } },
          }),
          catalogModel('gpt-5.6-luna'),
        ],
      },
    });
    renderCards({
      initial: {
        anthropicMessagesSafeguardsModels: ['.*'],
        codexAutoApprovalModels: ['.*'],
      },
      modelsPreview,
      scope: 'global',
    });

    const statuses = screen.getAllByRole('status').map(node => node.textContent);
    expect(statuses[0]).toBe('Fallback order: guard-decision, unlisted-decision, unlisted-chat (+1 more)');
    expect(statuses[1]).toBe('Matched: gpt-5.6-luna');
  });

  it('expands OpenAI Chat Completions reasoning settings to override and revert each field individually', async () => {
    const { getDraft } = renderCards({
      parentLayers: {
        global: {
          openaiChatCompletionsReasoningTextField: 'reasoning_content',
          openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
          openaiChatCompletionsNormalizeSameProtocolReasoning: true,
        },
      },
      scope: 'key',
    });

    const headerTitle = i18n.t('settings.client.openaiChatCompletionsReasoning.title');
    const headerCombo = screen.getByRole('combobox', { name: headerTitle });
    expect(headerCombo.textContent).toContain('Custom (Global)');

    const disclosure = screen.getByRole('button', { name: headerTitle });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');

    const fieldCombo = screen.getByRole('combobox', {
      name: i18n.t('settings.client.openaiChatCompletionsReasoning.textField.title'),
    });
    expect(fieldCombo.textContent).toContain('reasoning_content (Global)');
    fireEvent.click(fieldCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'reasoning' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      openaiChatCompletionsReasoningTextField: 'reasoning',
    });
    fireEvent.click(fieldCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'reasoning_content (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({});

    const sidecarCombo = screen.getByRole('combobox', {
      name: i18n.t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.title'),
    });
    expect(sidecarCombo.textContent).toContain('thinking_blocks (Global)');
    fireEvent.click(sidecarCombo);
    fireEvent.click(await screen.findByRole('option', {
      name: i18n.t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.options.off'),
    }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      openaiChatCompletionsRoundTripSidecar: 'off',
    });
    fireEvent.click(sidecarCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'thinking_blocks (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({});

    const normalizeCombo = screen.getByRole('combobox', {
      name: i18n.t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.title'),
    });
    expect(normalizeCombo.textContent).toContain('On (Global)');
    fireEvent.click(normalizeCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      openaiChatCompletionsNormalizeSameProtocolReasoning: false,
    });
    fireEvent.click(normalizeCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'On (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
  });

  it('applies presets, reveals child fields on Custom, and clears overrides via the header dropdown without touching unrelated settings', async () => {
    const { getDraft } = renderCards({
      initial: { randomizeUpstreams: true },
      parentLayers: {
        global: { openaiChatCompletionsReasoningTextField: 'reasoning' },
      },
      scope: 'key',
    });

    const headerTitle = i18n.t('settings.client.openaiChatCompletionsReasoning.title');
    const headerCombo = screen.getByRole('combobox', { name: headerTitle });
    const disclosure = screen.getByRole('button', { name: headerTitle });
    const deepseekLabel = i18n.t('settings.client.openaiChatCompletionsReasoning.presets.deepseek');
    const customLabel = i18n.t('settings.client.openaiChatCompletionsReasoning.custom');

    expect(headerCombo.textContent).toContain('Custom (Global)');
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(headerCombo);
    fireEvent.click(await screen.findByRole('option', { name: customLabel }));
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(toClientSettingsOverrides(getDraft())).toEqual({ randomizeUpstreams: true });

    fireEvent.click(headerCombo);
    fireEvent.click(await screen.findByRole('option', { name: deepseekLabel }));
    expect(headerCombo.textContent).toContain(deepseekLabel);
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      randomizeUpstreams: true,
      openaiChatCompletionsReasoningTextField: 'reasoning_content',
      openaiChatCompletionsRoundTripSidecar: 'reasoning_details',
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    });

    fireEvent.click(headerCombo);
    fireEvent.click(await screen.findByRole('option', { name: 'Custom (Global)' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ randomizeUpstreams: true });
    expect(headerCombo.textContent).toContain('Custom (Global)');
  });
});
