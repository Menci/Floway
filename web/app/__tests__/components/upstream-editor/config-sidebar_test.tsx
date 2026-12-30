import { cleanup, fireEvent, screen } from '@testing-library/react';
import { forwardRef, type PropsWithChildren } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { UpstreamConfigSidebar } from '../../../src/components/upstream-editor/config-sidebar';
import { valuesFromRecord, type UpstreamEditorValues } from '../../../src/components/upstream-editor/data';
import { i18n } from '../../../src/i18n';
import { upstreamRecord } from '../../api/upstream-fixture';
import { upstreamVendorLocaleNamespace } from '@floway-dev/upstream-web';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

vi.mock('@floway-dev/web-ui', async importOriginal => ({
  ...(await importOriginal<typeof import('@floway-dev/web-ui')>()),
  ScrollArea: forwardRef<HTMLDivElement, PropsWithChildren>(({ children }, ref) => <div ref={ref}>{children}</div>),
}));

function SidebarHarness({ record }: { record: UpstreamRecord }) {
  const form = useForm<UpstreamEditorValues>({ defaultValues: valuesFromRecord(record) });
  return (
    <FormProvider {...form}>
      <UpstreamConfigSidebar
        catalogAvailable={false}
        discovered={[]}
        editLevel="full"
        onPatch={vi.fn()}
        proxies={[]}
        record={record}
        runtime={{ kind: 'node', runtimeLocation: 'TEST' }}
      />
    </FormProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe('UpstreamConfigSidebar pluginUnavailable handling', () => {
  it('hides ApiPathsSection and skips usageRefreshRequirement when pluginUnavailable is true', () => {
    const usageRefreshRequirement = vi.fn((_config: unknown, state: { accounts: unknown[] }) => ({
      disabled: state.accounts.length === 0,
    }));
    const registration = createMockUpstreamWebRegistration('acme-plugin-kind', {
      supportsUsageRefresh: true,
      usageRefreshRequirement,
      ApiPathsSection: () => <div data-testid="plugin-api-paths">Custom API paths</div>,
    });

    const unavailableRecord = {
      ...upstreamRecord('up_acme', {
        kind: 'custom',
        config: {
          baseUrl: 'https://acme.example',
          apiKey: '',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
          openaiResponsesRetentionSeconds: 0,
          openaiResponsesWebSocket: false,
        },
        manual_models: [],
        state: null,
      }),
      kind: 'acme-plugin-kind',
      state: null,
      pluginUnavailable: true,
    } as unknown as UpstreamRecord;

    const availableRecord = {
      ...unavailableRecord,
      state: { accounts: [{ id: 'a1' }] },
      pluginUnavailable: false,
    } as unknown as UpstreamRecord;

    withMockUpstreamWebRegistrations([registration], () => {
      const { unmount } = renderInApp(<SidebarHarness record={unavailableRecord} />);
      expect(screen.queryByTestId('plugin-api-paths')).toBeNull();
      expect(screen.queryByText(i18n.t('upstreams.editor.sections.apiPaths'))).toBeNull();
      expect(usageRefreshRequirement).not.toHaveBeenCalled();
      unmount();

      renderInApp(<SidebarHarness record={availableRecord} />);
      expect(screen.getByTestId('plugin-api-paths')).toBeTruthy();
      expect(usageRefreshRequirement).toHaveBeenCalled();
    });
  });

  it('resolves usageRefreshRequirement.hintKey in default namespace for built-ins and vendor namespace for namespaced plugins', async () => {
    const ollamaRecord = upstreamRecord('up_ollama', {
      kind: 'ollama',
      config: { baseUrl: 'http://127.0.0.1:11434', apiKey: '', cloudUsage: false },
      manual_models: [],
      state: null,
    });

    const infoButtonName = `${i18n.t('upstreams.editor.usageRefresh.interval')} information`;

    const builtinView = renderInApp(<SidebarHarness record={ollamaRecord} />);
    fireEvent.click(screen.getByRole('button', { name: infoButtonName }));
    expect(await screen.findByText(content => content.includes(i18n.t('upstreamVendors.ollama.usageRefreshRequirement')))).toBeTruthy();
    builtinView.unmount();

    const pluginKind = 'acme.plugin:usage';
    const pluginNs = upstreamVendorLocaleNamespace(pluginKind);
    const pluginHint = 'Enable Acme billing telemetry to poll usage.';
    i18n.addResourceBundle('en', pluginNs, { usageRefreshRequirement: pluginHint }, true, true);

    const registration = createMockUpstreamWebRegistration(pluginKind, {
      supportsUsageRefresh: true,
      usageRefreshRequirement: () => ({
        disabled: true,
        hintKey: 'usageRefreshRequirement',
      }),
    });
    const pluginRecord = {
      ...ollamaRecord,
      id: 'up_acme_usage',
      kind: pluginKind,
    } as unknown as UpstreamRecord;

    try {
      await withMockUpstreamWebRegistrations([registration], async () => {
        renderInApp(<SidebarHarness record={pluginRecord} />);
        fireEvent.click(screen.getByRole('button', { name: infoButtonName }));
        expect(await screen.findByText(content => content.includes(pluginHint))).toBeTruthy();
      });
    } finally {
      i18n.removeResourceBundle('en', pluginNs);
    }
  });
});
