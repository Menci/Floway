import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UpstreamRecord } from '../../src/api/types';
import { ApiPathsSection, UpstreamKindConfigSection } from '../../src/components/upstream-editor/upstream-kind-config';
import { getWebPluginClientState } from '../../src/plugins/client-state';
import { PluginErrorBoundary } from '../../src/plugins/error-boundary';
import { resetWebPluginsForTesting } from '../../src/plugins/loader';
import { upstreamWebRegistry } from '../../src/upstreams';
import { upstreamRecord } from '../api/upstream-fixture';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';
import { renderInApp } from '@floway-dev/web-winui/testing';

const crashingPluginRegistration = (): AnyUpstreamWebRegistration => ({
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
    throw new Error('ConfigSection render boom');
  },
  ApiPathsSection: () => {
    throw new Error('ApiPathsSection render boom');
  },
});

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
  it('catches a crashing plugin ConfigSection, renders diagnostic fallback + JSON preview, and records WEB_RENDER_CRASH', () => {
    upstreamWebRegistry.setPluginOverlay('crash-plugin', [crashingPluginRegistration()]);
    const record = {
      ...upstreamRecord('up_crash', {
        kind: 'custom',
        config: {
          baseUrl: 'https://crash.example',
          apiKey: 'secret-token',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
          openaiResponsesRetentionSeconds: 0,
        },
        manual_models: [],
        state: null,
      }),
      kind: 'crash-vendor',
      config: { baseUrl: 'https://crash.example', apiKey: 'secret-token' },
    } as unknown as UpstreamRecord;

    renderInApp(
      <div>
        <div data-testid="host-sibling">Host dashboard alive</div>
        <UpstreamKindConfigSection onPatch={() => {}} record={record} />
      </div>,
    );

    expect(screen.getByTestId('host-sibling').textContent).toBe('Host dashboard alive');
    expect(screen.getByText('Plugin UI failed to render')).toBeTruthy();
    expect(screen.getByText(/ConfigSection render boom/)).toBeTruthy();
    expect(screen.getByText(/"baseUrl": "https:\/\/crash\.example"/)).toBeTruthy();

    const entry = getWebPluginClientState().plugins['crash-plugin'];
    expect(entry?.status).toBe('failed');
    expect(entry?.diagnostics.some(item =>
      item.code === 'WEB_RENDER_CRASH' && item.message.includes('ConfigSection render boom'))).toBe(true);
  });

  it('catches a crashing plugin ApiPathsSection without crashing sibling UI', () => {
    upstreamWebRegistry.setPluginOverlay('crash-plugin', [crashingPluginRegistration()]);
    const record = {
      ...upstreamRecord('up_crash_paths', {
        kind: 'custom',
        config: {
          baseUrl: 'https://crash.example',
          apiKey: '',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
          openaiResponsesRetentionSeconds: 0,
        },
        manual_models: [],
        state: null,
      }),
      kind: 'crash-vendor',
      config: { baseUrl: 'https://crash.example' },
    } as unknown as UpstreamRecord;

    renderInApp(
      <div>
        <div data-testid="host-sibling">Still healthy</div>
        <ApiPathsSection readOnly={false} record={record} />
      </div>,
    );

    expect(screen.getByTestId('host-sibling').textContent).toBe('Still healthy');
    expect(screen.getByText('Plugin UI failed to render')).toBeTruthy();
    expect(screen.getByText(/ApiPathsSection render boom/)).toBeTruthy();
  });

  it('renders children normally when no render error is thrown', () => {
    renderInApp(
      <PluginErrorBoundary config={{}} kind="healthy" pluginId="healthy-plugin" section="config">
        <div data-testid="healthy-child">Healthy plugin form</div>
      </PluginErrorBoundary>,
    );

    expect(screen.getByTestId('healthy-child').textContent).toBe('Healthy plugin form');
    expect(getWebPluginClientState().plugins['healthy-plugin']).toBeUndefined();
  });
});
