import { useEffect } from 'react';
import { useLocation } from 'react-router';

import { useTranslation } from '../i18n/translation';
import { useSiteSettingsStore } from '../stores/site-settings-store';
import { pageLabelKeys } from './sidebar/page-labels';
import { withoutUiTextEditorMarkers } from '@floway-dev/web-ui-text-editor';

const titleKeyForPathname = (pathname: string) => {
  if (pathname === '/') return 'auth.login.title';
  if (pathname === '/dashboard') return 'app.consoleTitle';
  if (/^\/dashboard\/providers\/upstreams\/new\/[^/]+$/.test(pathname)) {
    return 'upstreams.editor.documentTitleNew';
  }
  if (/^\/dashboard\/providers\/upstreams\/[^/]+\/copy$/.test(pathname)) {
    return 'upstreams.editor.documentTitleCopy';
  }
  if (/^\/dashboard\/providers\/upstreams\/[^/]+$/.test(pathname)) {
    return 'upstreams.editor.documentTitleEdit';
  }
  if (pathname === '/dashboard/services/api-keys/new') {
    return 'apiKeys.detail.documentTitleNew';
  }
  if (/^\/dashboard\/services\/api-keys\/[^/]+$/.test(pathname)) {
    return 'apiKeys.detail.documentTitleEdit';
  }
  if (/^\/dashboard\/admin\/plugins\/[^/]+$/.test(pathname)) {
    return 'plugins.detail.documentTitle';
  }

  return pageLabelKeys.get(pathname) ?? 'app.title';
};

// The only writer of the document title. A route `meta` export cannot replace
// it: server rendering is off and the one prerendered route resolves no leaf,
// so `meta` reaches no static file and at runtime loses to this effect anyway,
// in English on a zh-Hans dashboard.
export function DocumentTitleSync() {
  const location = useLocation();
  const { i18n, t } = useTranslation();
  const siteName = useSiteSettingsStore(state => state.siteName);

  useEffect(() => {
    withoutUiTextEditorMarkers(() => {
      const title = t(titleKeyForPathname(location.pathname));
      window.document.title = t('app.documentTitle', { title, siteName: siteName ?? t('app.title') });
    });
  }, [i18n.language, location.pathname, siteName, t]);

  return null;
}
