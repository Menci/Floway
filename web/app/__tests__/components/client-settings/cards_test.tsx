import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { ClientSettingsCards } from '../../../src/components/client-settings/cards';
import {
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from '../../../src/components/client-settings/draft';
import { i18n, setLanguage } from '../../../src/i18n';
import {
  resolveClientSettings,
  type ClientSettingsLayers,
  type ClientSettingsOverrideScope,
  type ClientSettingsOverrides,
} from '@floway-dev/gateway-contracts';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(async () => {
  await setLanguage('en');
});

const renderCards = ({
  initial = {},
  parentLayers = {},
  savedEffectiveOpenAIResponsesRetentionSeconds = null,
  scope = 'key',
}: {
  initial?: ClientSettingsOverrides;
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
      i18n.t('settings.client.openaiResponsesPingKeepAlive.title'),
      i18n.t('settings.client.anthropicMessagesCacheTtl.title'),
    ]);

    expect(comboboxes[0]!.textContent).toContain('On (Global)');
    expect((comboboxes[1] as HTMLInputElement).value).toBe('');
    expect((comboboxes[1] as HTMLInputElement).placeholder).toBe('7 days (Global)');
    expect(comboboxes[2]!.textContent).toContain('Off (User)');
    expect(comboboxes[3]!.textContent).toContain('On (Global)');
    expect(comboboxes[4]!.textContent).toContain('Off (Default)');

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
});
