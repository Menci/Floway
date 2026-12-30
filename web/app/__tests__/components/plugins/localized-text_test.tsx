import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { usePluginsDataStore } from '../../../src/components/plugins/data-store';
import {
  createDegradedUpstreamWebRegistration,
  wrapPluginUpstreamRegistration,
} from '../../../src/components/plugins/degraded-upstream';
import { PluginDetailPage } from '../../../src/components/plugins/detail-page';
import { PluginInstallDialog } from '../../../src/components/plugins/install-dialog';
import { PluginsList } from '../../../src/components/plugins/list';
import { i18n, setLanguage } from '../../../src/i18n';
import { useTranslation } from '../../../src/i18n/translation';
import { resetWebPluginsForTesting } from '../../../src/plugins/loader';
import { localizedUpstreamKindLabel } from '../../../src/upstreams';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginRuntimeReport,
} from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

const localizedPlugin = (): PluginRuntimeReport => ({
  id: 'acme.bilingual',
  name: 'Zeta Provider',
  version: '2.0.0',
  sha256: 'sha-localized',
  enabled: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  manifest: {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: 'acme.bilingual',
    name: { en: 'Zeta Provider', 'zh-Hans': 'Alpha 服务商插件' },
    version: '2.0.0',
    description: { en: 'Connects to Acme API', 'zh-Hans': '连接 Acme 接口' },
    author: 'Acme Corp',
    hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
    contributions: {
      upstreams: [
        {
          kind: 'acme.bilingual:acme-ai',
          displayName: { en: 'Acme AI', 'zh-Hans': 'Acme 智能' },
        },
      ],
    },
  },
  serverStatus: 'active',
  webStatus: 'compatible',
  status: 'active',
  inUse: [],
  diagnostics: [],
});

const plainStringPlugin = (): PluginRuntimeReport => ({
  id: 'beta.brand',
  name: 'Beta',
  version: '1.0.0',
  sha256: 'sha-plain',
  enabled: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  manifest: {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: 'beta.brand',
    name: 'Beta',
    version: '1.0.0',
    description: 'Beta API',
    hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
    contributions: {
      upstreams: [{ kind: 'beta.brand:beta', displayName: 'Beta' }],
    },
  },
  serverStatus: 'active',
  webStatus: 'compatible',
  status: 'active',
  inUse: [],
  diagnostics: [],
});

const unparsedManifestPlugin = (): PluginRuntimeReport => ({
  id: 'legacy.schema',
  name: 'Legacy Fallback Name',
  version: '0.1.0',
  sha256: 'sha-legacy',
  enabled: true,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  manifest: null,
  serverStatus: 'incompatible',
  webStatus: 'not-provided',
  status: 'incompatible',
  inUse: [],
  diagnostics: [],
});

const renderWithRouter = (node: React.ReactElement) =>
  renderInApp(
    <RouterProvider
      router={createMemoryRouter([
        {
          path: '*',
          element: <OutcomeToastProvider>{node}</OutcomeToastProvider>,
        },
      ])}
    />,
  );

beforeEach(async () => {
  resetWebPluginsForTesting();
  usePluginsDataStore.getState().resetForTesting();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
});

afterEach(async () => {
  cleanup();
  resetWebPluginsForTesting();
  usePluginsDataStore.getState().resetForTesting();
  if (i18n.language !== 'en') {
    await setLanguage('en');
  }
});

describe('PluginLocalizedText host rendering', () => {
  it('resolves localized, plain-string, and null-manifest cards and re-sorts reactively on language change', async () => {
    const bilingual = localizedPlugin();
    const brand = plainStringPlugin();
    const legacy = unparsedManifestPlugin();

    const { container } = renderWithRouter(
      <PluginsList
        busyIds={new Set()}
        installBusy={false}
        onDownload={async () => {}}
        onInstallClick={() => {}}
        onToggleEnabled={async () => {}}
        onUninstall={async () => null}
        plugins={[bilingual, brand, legacy]}
      />,
    );

    const cardIds = () =>
      [...container.querySelectorAll<HTMLElement>('[data-plugin-id]')].map(el => el.dataset.pluginId);
    const bilingualCard = container.querySelector<HTMLElement>('[data-plugin-id="acme.bilingual"]')!;
    const legacyCard = container.querySelector<HTMLElement>('[data-plugin-id="legacy.schema"]')!;

    expect(cardIds()).toEqual(['beta.brand', 'legacy.schema', 'acme.bilingual']);
    expect(within(bilingualCard).getByText('Zeta Provider')).toBeTruthy();
    expect(within(bilingualCard).getByText('Connects to Acme API')).toBeTruthy();
    expect(within(bilingualCard).getByRole('switch', { name: i18n.t('plugins.actions.toggleNamed', { name: 'Zeta Provider' }) })).toBeTruthy();
    expect(screen.getByText('Acme AI')).toBeTruthy();
    expect(within(legacyCard).getByText('Legacy Fallback Name')).toBeTruthy();

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    expect(cardIds()).toEqual(['acme.bilingual', 'beta.brand', 'legacy.schema']);
    expect(within(bilingualCard).getByText('Alpha 服务商插件')).toBeTruthy();
    expect(within(bilingualCard).getByText('连接 Acme 接口')).toBeTruthy();
    expect(within(bilingualCard).getByRole('switch', { name: i18n.t('plugins.actions.toggleNamed', { name: 'Alpha 服务商插件' }) })).toBeTruthy();
    expect(screen.getByText('Acme 智能')).toBeTruthy();
  });

  it('reactively updates and re-sorts PluginDetailPage breadcrumb switcher, About description, and Provides text', async () => {
    const bilingual = localizedPlugin();
    const brand = plainStringPlugin();

    renderWithRouter(<PluginDetailPage plugin={bilingual} plugins={[bilingual, brand]} />);

    expect(screen.getByRole('button', {
      name: i18n.t('plugins.switcher.triggerAriaLabel', { name: 'Zeta Provider' }),
    })).toBeTruthy();
    expect(screen.getByText('Connects to Acme API')).toBeTruthy();
    expect(screen.getByText('Acme AI')).toBeTruthy();

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    const switcherTrigger = screen.getByRole('button', {
      name: i18n.t('plugins.switcher.triggerAriaLabel', { name: 'Alpha 服务商插件' }),
    });
    expect(switcherTrigger).toBeTruthy();
    expect(screen.getByText('连接 Acme 接口')).toBeTruthy();
    expect(screen.getByText('Acme 智能')).toBeTruthy();

    fireEvent.click(switcherTrigger);
    await screen.findByRole('option', { name: 'Alpha 服务商插件' });
    const optionLabels = screen.getAllByRole('option').map(el => el.textContent);
    expect(optionLabels).toEqual(['Alpha 服务商插件', 'Beta']);
  });

  it('reactively updates PluginInstallDialog staged name and description on language change', async () => {
    const bilingual = localizedPlugin();

    renderInApp(
      <PluginInstallDialog
        commitError={null}
        committing={false}
        existingPlugin={null}
        onChooseAnother={() => {}}
        onClose={() => {}}
        onCommit={() => {}}
        onDismissCommitError={() => {}}
        staged={{
          phase: 'ready',
          bytes: new ArrayBuffer(0),
          report: bilingual,
        }}
      />,
    );

    expect(screen.getByText('Zeta Provider')).toBeTruthy();
    expect(screen.getByText('Connects to Acme API')).toBeTruthy();

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    expect(screen.getByText('Alpha 服务商插件')).toBeTruthy();
    expect(screen.getByText('连接 Acme 接口')).toBeTruthy();
  });

  it('reactively resolves localized upstream displayName for degraded Mode-B and wrapped Mode-A registrations', async () => {
    const kind = 'broken.plugin:bilingual-vendor';
    const displayName = { en: 'Broken Vendor', 'zh-Hans': '故障服务商' };
    const degraded = createDegradedUpstreamWebRegistration(kind, displayName, []);

    const wrappedBase: AnyUpstreamWebRegistration = {
      kind: 'loaded.plugin:bilingual-vendor',
      catalogMode: 'remote',
      defaultName: 'Loaded Vendor',
      displayName: 'Loaded Vendor',
      icon: { kind: 'component', Component: () => <span>icon</span> },
      formatSummary: () => 'summary',
      cloneForCopy: (source, base) => ({ ...base, kind: source.kind, config: {}, state: null }),
      prepareFormConfig: record => record.config,
      ConfigSection: () => <div>loaded</div>,
    };
    const wrapped = wrapPluginUpstreamRegistration(
      'loaded.plugin',
      'sha-1',
      wrappedBase,
      { en: 'Loaded Vendor', 'zh-Hans': '已加载服务商' },
    );

    const DegradedConfig = degraded.ConfigSection;
    const WrappedConfig = wrapped.ConfigSection;

    function Probe() {
      const { t } = useTranslation();
      return (
        <div>
          <span data-testid="degraded-label">{localizedUpstreamKindLabel(kind, t, degraded)}</span>
          <span data-testid="wrapped-label">{localizedUpstreamKindLabel(wrapped.kind, t, wrapped)}</span>
          <DegradedConfig
            buildPreviewRecord={() => ({})}
            isPersisted
            onPatch={() => {}}
            readOnly={false}
            record={{ id: 'u1', kind, config: {} } as never}
          />
          <WrappedConfig
            buildPreviewRecord={() => ({})}
            isPersisted
            onPatch={() => {}}
            readOnly={false}
            record={{ id: 'u2', kind: wrapped.kind, pluginUnavailable: true, config: {} } as never}
          />
        </div>
      );
    }

    renderInApp(<Probe />);

    expect(screen.getByTestId('degraded-label').textContent).toBe('Broken Vendor');
    expect(screen.getByTestId('wrapped-label').textContent).toBe('Loaded Vendor');
    expect(screen.getByText(i18n.t('plugins.degraded.uiUnavailableBannerTitle', { name: 'Broken Vendor' }))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.degraded.bannerTitle', { name: 'Loaded Vendor' }))).toBeTruthy();

    await act(async () => {
      await setLanguage('zh-Hans');
    });

    expect(screen.getByTestId('degraded-label').textContent).toBe('故障服务商');
    expect(screen.getByTestId('wrapped-label').textContent).toBe('已加载服务商');
    expect(screen.getByText(i18n.t('plugins.degraded.uiUnavailableBannerTitle', { name: '故障服务商' }))).toBeTruthy();
    expect(screen.getByText(i18n.t('plugins.degraded.bannerTitle', { name: '已加载服务商' }))).toBeTruthy();
  });
});
