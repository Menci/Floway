import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { ClientSettingsSectionHeader } from '../../../src/components/client-settings/section-header';
import { i18n, setLanguage } from '../../../src/i18n';
import type { ClientSettingsOverrideScope } from '@floway-dev/gateway-contracts';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(async () => {
  await setLanguage('en');
});

describe('ClientSettingsSectionHeader', () => {
  it.each<ClientSettingsOverrideScope>(['global', 'user', 'key'])(
    'shows the hierarchy tooltip with %s highlighted as the current scope',
    async scope => {
      renderInApp(<ClientSettingsSectionHeader scope={scope} />);

      expect(screen.getByRole('heading', { level: 4 }).textContent).toBe(i18n.t(`settings.client.titles.${scope}`));

      const trigger = screen.getByRole('button', { name: i18n.t('settings.client.scopesInfo.label') });
      fireEvent.focus(trigger);

      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip.textContent).toContain(i18n.t('settings.client.scopesInfo.overview'));

      const strongLabels = [...tooltip.querySelectorAll('strong')].map(node => node.textContent);
      expect(strongLabels).toEqual(['global', 'user', 'key'].map(itemScope => {
        const base = i18n.t(`settings.client.sources.${itemScope as ClientSettingsOverrideScope}`);
        return itemScope === scope
          ? i18n.t('settings.client.scopesInfo.currentScope', { scope: base })
          : base;
      }));

      for (const itemScope of ['global', 'user', 'key'] as const) {
        expect(tooltip.textContent).toContain(i18n.t(`settings.client.scopesInfo.entries.${itemScope}`));
      }
    },
  );

  it('renders localized Chinese copy with full-width punctuation', async () => {
    await setLanguage('zh-Hans');
    renderInApp(<ClientSettingsSectionHeader scope="global" />);

    const trigger = screen.getByRole('button', { name: i18n.t('settings.client.scopesInfo.label') });
    fireEvent.focus(trigger);

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('全局（您当前在此）：侧边栏“管理 → 站点设置”（仅管理员）');
    expect(tooltip.textContent).toContain('用户：侧边栏底部点击用户名进入“设置”');
    expect(tooltip.textContent).toContain('API 密钥：侧边栏“服务 → API 密钥”，打开具体密钥');
  });
});
