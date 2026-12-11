import { useCallback, useMemo, useState } from 'react';
import { useLocation, useMatches, useOutlet, useOutletContext } from 'react-router';

import type { ApiKey } from '../api/types';
import { ApiKeysVariantSwitcher } from '../components/api-keys/variant-switcher';
import { useApiKeysVariants } from '../components/api-keys/variants';
import type { BreadcrumbSegment } from '../components/ui/breadcrumb-header';
import { SubpageShell } from '../components/ui/subpage-shell';
import { useTranslation } from '../i18n/translation';
import { dashboardSubpageHostHandle } from '../lib/dashboard-route-handle';

const API_KEYS_ROOT = '/dashboard/services/api-keys';

export const handle = dashboardSubpageHostHandle;

export interface ApiKeysLayoutOutletContext {
  setDetailTitle: (title: string | null, pathname?: string) => void;
}

export const useApiKeysLayoutContext = (): ApiKeysLayoutOutletContext =>
  useOutletContext<ApiKeysLayoutOutletContext>();

const readDetailTitleFromMatches = (matches: ReturnType<typeof useMatches>): string | null => {
  for (let i = matches.length - 1; i >= 0; i--) {
    const data = matches[i]?.loaderData;
    if (data && typeof data === 'object' && 'apiKey' in data) {
      const key = (data as { apiKey?: ApiKey | null }).apiKey;
      if (key && typeof key.name === 'string') return key.name;
    }
  }
  return null;
};

export default function DashboardServicesApiKeysLayout() {
  const { t } = useTranslation();
  const location = useLocation();
  const matches = useMatches();
  const { headerMode, transitionStyle } = useApiKeysVariants();
  const [titleOverride, setTitleOverride] = useState<{ pathname: string; title: string | null } | null>(null);

  const normalizedPath = location.pathname.replace(/\/+$/, '');
  const isRoot = normalizedPath === API_KEYS_ROOT;
  const isNew = normalizedPath === `${API_KEYS_ROOT}/new`;

  const setDetailTitle = useCallback((title: string | null, pathname?: string) => {
    setTitleOverride({ pathname: pathname ?? location.pathname, title });
  }, [location.pathname]);

  const outletContext = useMemo<ApiKeysLayoutOutletContext>(() => ({ setDetailTitle }), [setDetailTitle]);
  const outlet = useOutlet(outletContext);

  const activeOverride = titleOverride?.pathname === location.pathname ? titleOverride.title : null;
  const matchedName = readDetailTitleFromMatches(matches);
  const leafTitle = activeOverride
    ?? matchedName
    ?? (isNew ? t('apiKeys.detail.documentTitleNew') : t('apiKeys.detail.documentTitleEdit'));

  const segments: BreadcrumbSegment[] = isRoot
    ? [{ label: t('apiKeys.title') }]
    : [
        { label: t('apiKeys.title'), to: API_KEYS_ROOT },
        { label: leafTitle },
      ];

  return <>
    <SubpageShell
      breadcrumbAriaLabel={t('apiKeys.breadcrumbLabel')}
      description={isRoot && headerMode === 'scrolling' ? t('apiKeys.description') : undefined}
      headerMode={headerMode}
      outlet={outlet}
      rootPath={API_KEYS_ROOT}
      segments={segments}
      transitionStyle={transitionStyle}
    />
    <ApiKeysVariantSwitcher />
  </>;
}
