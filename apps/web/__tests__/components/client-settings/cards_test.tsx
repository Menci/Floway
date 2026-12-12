import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { ClientSettingsCards } from '../../../src/components/client-settings/cards';
import type { CodexModelsPreviewState } from '../../../src/components/client-settings/codex-preview';
import {
  draftFromClientSettings,
  hasInvalidClientSettingsDraft,
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from '../../../src/components/client-settings/draft';
import { i18n, setLanguage } from '../../../src/i18n';
import { renderInApp } from '../../render';
import {
  resolveClientSettings,
  type ClientSettingsLayers,
  type ClientSettingsOverrideScope,
  type ClientSettingsOverrides,
} from '@floway-dev/protocols/browser';

beforeEach(async () => {
  await setLanguage('en');
});

const renderCards = ({
  codexPreview,
  initial = {},
  parentLayers = {},
  savedEffectiveOpenAIResponsesRetentionSeconds = null,
  scope = 'key',
}: {
  codexPreview?: CodexModelsPreviewState;
  initial?: ClientSettingsOverrides;
  parentLayers?: ClientSettingsLayers;
  savedEffectiveOpenAIResponsesRetentionSeconds?: number | null;
  scope?: ClientSettingsOverrideScope;
} = {}) => {
  let latestDraft: ClientSettingsDraft = draftFromClientSettings(initial);

  function Host() {
    const [draft, setDraft] = useState<ClientSettingsDraft>(() => draftFromClientSettings(initial));
    return (
      <ClientSettingsCards
        codexPreview={codexPreview}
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

  const view = renderInApp(<Host />);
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
  it('renders the five settings in the required order with inherited origin labels', async () => {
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
      i18n.t('settings.client.openaiResponsesPingKeepAlive.title'),
      i18n.t('settings.client.codexAutoApproval.title'),
    ]);

    expect(comboboxes[0]!.textContent).toContain('On (Global)');
    expect((comboboxes[1] as HTMLInputElement).value).toBe('');
    expect((comboboxes[1] as HTMLInputElement).placeholder).toBe('7 days (Global)');
    expect(comboboxes[2]!.textContent).toContain('Off (User)');
    expect(comboboxes[3]!.textContent).toContain('On (Global)');
    expect(comboboxes[4]!.textContent).toContain('codex-auto-review (Default)');

    // Overriding ping keep-alive to Off writes an explicit boolean override; reverting to inherit clears it.
    fireEvent.click(comboboxes[3]!);
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ openaiResponsesPingKeepAlive: false });

    fireEvent.click(comboboxes[3]!);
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

    // Switching to Per protocol upgrades to an expander and auto-opens it.
    const disclosure = screen.getByRole('button', { name: i18n.t('settings.client.earlyStreamResponse.title') });
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');

    const responsesCombo = screen.getByRole('combobox', { name: /OpenAI Responses$/ });
    const anthropicCombo = screen.getByRole('combobox', { name: /Anthropic Messages$/ });
    expect(responsesCombo.textContent).toContain('Off (User)');
    expect(anthropicCombo.textContent).toContain('Off (User)');

    // Keeping all protocol rows inherited still normalizes cleanly to {} on save.
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
  });

  it('inherits uniform Global value per protocol when User scope is empty', async () => {
    renderCards({
      parentLayers: {
        global: { earlyStreamResponse: { mode: 'all', value: true } },
      },
      scope: 'key',
    });

    const top = screen.getByRole('combobox', { name: i18n.t('settings.client.earlyStreamResponse.title') });
    fireEvent.click(top);
    fireEvent.click(await screen.findByRole('option', { name: 'Per protocol' }));

    expect(screen.getByRole('combobox', { name: /OpenAI Responses$/ }).textContent).toContain('On (Global)');
    expect(screen.getByRole('combobox', { name: /Anthropic Messages$/ }).textContent).toContain('On (Global)');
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

    // Overriding one protocol row promotes top-level to explicit Per protocol while keeping sibling inheritance intact.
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

    // Typing a shorter whole-day window sets an explicit override and warns about shrinking.
    typeRetention(input, '7');
    expect(toClientSettingsOverrides(getDraft())).toEqual({ openaiResponsesRetentionSeconds: 7 * 86400 });
    expect(screen.getByText(i18n.t('settings.client.openaiResponsesRetention.warnings.key.shrink'))).toBeTruthy();

    // Selecting Off explicitly sets 0 and warns about disabling.
    fireEvent.click(input);
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('apiKeys.retention.offPersist') }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ openaiResponsesRetentionSeconds: 0 });
    expect(screen.getByText(i18n.t('settings.client.openaiResponsesRetention.warnings.key.disable'))).toBeTruthy();

    // Clearing the input reverts to inherit (empty override) and dismisses the warning.
    typeRetention(input, '');
    expect(toClientSettingsOverrides(getDraft())).toEqual({});
    expect(screen.queryByText(i18n.t('settings.client.openaiResponsesRetention.warnings.key.disable'))).toBeNull();

    // Typing an invalid sub-day value surfaces the validation alert.
    typeRetention(input, '12h');
    expect(getDraft().openaiResponsesRetentionSeconds).toBe('invalid');
    expect(screen.getByRole('alert').textContent).toBe(i18n.t('apiKeys.retention.invalid'));
  });

  it('edits, reorders, validates, and previews Codex auto-approval model rules across inheritance states', async () => {
    const { getDraft } = renderCards({
      codexPreview: { status: 'ready', slugs: ['gpt-5.6-luna', 'codex-auto-review'] },
      parentLayers: {
        global: { codexAutoApprovalModels: ['codex-auto-review'] },
      },
      scope: 'user',
    });

    const modeSelect = screen.getByRole('combobox', { name: i18n.t('settings.client.codexAutoApproval.title') });
    expect(modeSelect.textContent).toContain('codex-auto-review (Global)');

    // Expand to inspect inherited rules and live matched model preview.
    const disclosure = screen.getByRole('button', { name: i18n.t('settings.client.codexAutoApproval.title') });
    fireEvent.click(disclosure);
    expect(screen.getByText('codex-auto-review')).toBeTruthy();

    // Adding a rule forks into an explicit custom override; blank then invalid regex blocks save.
    fireEvent.click(screen.getByRole('button', { name: i18n.t('settings.client.codexAutoApproval.addRule') }));
    const rule2 = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rule 2' });
    expect(hasInvalidClientSettingsDraft(getDraft())).toBe(true);
    fireEvent.change(rule2, { target: { value: '[' } });
    expect(screen.getByText(i18n.t('settings.client.codexAutoApproval.invalidRegex'))).toBeTruthy();

    fireEvent.change(rule2, { target: { value: 'gpt-.*-luna' } });
    expect(hasInvalidClientSettingsDraft(getDraft())).toBe(false);

    // Reorder rule 2 above rule 1 via keyboard chord and observe matched slug update.
    const grip = screen.getByRole('button', { name: 'Reorder rule 2' });
    grip.focus();
    fireEvent.keyDown(grip, { key: 'ArrowUp', altKey: true, shiftKey: true });
    expect(toClientSettingsOverrides(getDraft())).toEqual({
      codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
    });
    expect(screen.getByText('gpt-5.6-luna')).toBeTruthy();

    // Switching to Codex chooses stores [] and collapses to a plain SettingsCard.
    fireEvent.click(modeSelect);
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('settings.client.codexAutoApproval.codexChooses') }));
    expect(toClientSettingsOverrides(getDraft())).toEqual({ codexAutoApprovalModels: [] });
    expect(screen.queryByRole('button', { name: i18n.t('settings.client.codexAutoApproval.title') })).toBeNull();
  });
});
