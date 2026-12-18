import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { ApiPathsSection, UpstreamKindConfigSection } from '../../../src/components/upstream-editor/upstream-kind-config';
import { i18n } from '../../../src/i18n';
import { commitWebPluginClientState, getWebPluginClientState } from '../../../src/plugins/client-state';
import { resetWebPluginsForTesting } from '../../../src/plugins/loader';
import { upstreamContributionDriverForTesting } from '../../../src/upstreams';
import { upstreamRecord } from '../../api/upstream-fixture';
import type { PluginWebRuntimeEntry } from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';
import { renderInApp } from '@floway-dev/web-winui/testing';

const commitCrashPlugin = (shouldCrash = true, sha256 = 'sha-v1'): void => {
  const entry: PluginWebRuntimeEntry = {
    id: 'crash-plugin',
    name: 'Crash Plugin',
    version: '1.0.0',
    sha256,
    status: 'compatible',
    serverStatus: 'active',
    contributions: { upstreams: [{ kind: 'crash-vendor', displayName: 'Crash Vendor' }] },
    entryUrl: `/api/plugins/crash-plugin/${sha256}/web/index.mjs`,
    styleUrls: [],
    localeUrls: {},
    diagnostics: [],
  };
  const session = upstreamContributionDriverForTesting.createSetupSession('crash-plugin', entry);
  (session.contextMethods.registerUpstream as (registration: AnyUpstreamWebRegistration) => void)(
    crashingPluginRegistration(shouldCrash),
  );
  session.commit([]);
};

const crashingPluginRegistration = (shouldCrash = true): AnyUpstreamWebRegistration => ({
  kind: 'crash-vendor',
  catalogMode: 'remote',
  defaultName: 'Crash Vendor',
  displayName: 'Crash Vendor',
  icon: { kind: 'component', Component: () => <span>icon</span> },
  formatSummary: () => 'Crash Vendor',
  cloneForCopy: (source, base) => ({
    ...base,
    kind: source.kind,
    config: structuredClone(source.config),
    state: structuredClone(source.state),
  }),
  prepareFormConfig: record => structuredClone(record.config),
  ConfigSection: () => {
    if (shouldCrash) throw new Error('ConfigSection render boom');
    return <div data-testid="recovered-plugin">Recovered v2</div>;
  },
  ApiPathsSection: () => {
    throw new Error('ApiPathsSection render boom');
  },
});

const crashUpstreamRecord = (
  id: string,
  config: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): UpstreamRecord => ({
  ...upstreamRecord(id, {
    kind: 'custom',
    config: {
      baseUrl: 'https://crash.example',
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
  kind: 'crash-vendor',
  config,
  ...extra,
}) as unknown as UpstreamRecord;

beforeEach(() => {
  resetWebPluginsForTesting();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  resetWebPluginsForTesting();
  vi.restoreAllMocks();
});

describe('PluginErrorBoundary', () => {
  it('catches a crashing plugin ConfigSection, renders shared issues expander + JSON preview, and records WEB_RENDER_CRASH', () => {
    commitCrashPlugin(true);
    const record = crashUpstreamRecord('up_crash', { baseUrl: 'https://crash.example', apiKey: 'secret-token' });

    renderInApp(
      <div>
        <div data-testid="host-sibling">Host dashboard alive</div>
        <UpstreamKindConfigSection onPatch={() => {}} record={record} />
      </div>,
    );

    expect(screen.getByTestId('host-sibling').textContent).toBe('Host dashboard alive');
    expect(screen.getByText(i18n.t('plugins.errorBoundary.title'))).toBeTruthy();
    expect(screen.getByText('ConfigSection render boom')).toBeTruthy();
    expect(screen.getByText('WEB_RENDER_CRASH')).toBeTruthy();
    expect(screen.getByText(/"baseUrl": "https:\/\/crash\.example"/)).toBeTruthy();

    const entry = getWebPluginClientState().plugins['crash-plugin'];
    expect(entry?.status).toBe('failed');
    expect(entry?.sha256).toBeNull();
    expect(entry?.serverStatus).toBeNull();
    expect(entry?.diagnostics.some(item =>
      item.code === 'WEB_RENDER_CRASH' && item.message.includes('ConfigSection render boom'))).toBe(true);
  });

  it('catches a crashing plugin ApiPathsSection without crashing sibling UI', () => {
    commitCrashPlugin(true);
    const record = crashUpstreamRecord('up_crash_paths', { baseUrl: 'https://crash.example' });

    renderInApp(
      <div>
        <div data-testid="host-sibling">Still healthy</div>
        <ApiPathsSection readOnly={false} record={record} />
      </div>,
    );

    expect(screen.getByTestId('host-sibling').textContent).toBe('Still healthy');
    expect(screen.getByText(i18n.t('plugins.errorBoundary.title'))).toBeTruthy();
    expect(screen.getByText('ApiPathsSection render boom')).toBeTruthy();
    expect(screen.queryByText(i18n.t('plugins.degraded.configPreview'))).toBeNull();
  });

  it('resets a tripped PluginErrorBoundary when the owning plugin sha256 changes on upgrade', () => {
    commitWebPluginClientState({
      synced: true,
      syncError: null,
      plugins: {
        'crash-plugin': {
          pluginId: 'crash-plugin',
          sha256: 'sha-v1',
          status: 'loaded',
          serverStatus: 'active',
          diagnostics: [],
        },
      },
    });
    commitCrashPlugin(true, 'sha-v1');
    const record = crashUpstreamRecord('up_upgrade', { baseUrl: 'https://crash.example' });

    renderInApp(<UpstreamKindConfigSection onPatch={() => {}} record={record} />);
    expect(screen.getByText(i18n.t('plugins.errorBoundary.title'))).toBeTruthy();

    act(() => {
      commitCrashPlugin(false, 'sha-v2');
      commitWebPluginClientState({
        plugins: {
          'crash-plugin': {
            pluginId: 'crash-plugin',
            sha256: 'sha-v2',
            status: 'loaded',
            serverStatus: 'active',
            diagnostics: [],
          },
        },
      });
    });

    expect(screen.getByTestId('recovered-plugin').textContent).toBe('Recovered v2');
  });

  it('renders DegradedConfigView when record.pluginUnavailable is true even if the web bundle loaded', () => {
    commitCrashPlugin(false);
    const record = crashUpstreamRecord(
      'up_server_down',
      { baseUrl: 'https://unavailable.example' },
      { pluginUnavailable: true },
    );

    renderInApp(<UpstreamKindConfigSection onPatch={() => {}} record={record} />);

    expect(screen.queryByTestId('recovered-plugin')).toBeNull();
    expect(screen.getByText(i18n.t('plugins.degraded.bannerTitle', { name: 'Crash Vendor' }))).toBeTruthy();
    expect(screen.getByText(/"baseUrl": "https:\/\/unavailable\.example"/)).toBeTruthy();
  });
});
