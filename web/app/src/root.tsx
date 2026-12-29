import { lazy, Suspense, useSyncExternalStore } from 'react';
import {
  Links,
  Outlet,
  Scripts,
} from 'react-router';
import criticalCss from 'virtual:floway-critical.css?inline';

import type { Route } from './+types/root';
import flowayLogoUrl from './assets/floway-blue.svg?no-inline';
import { DocumentTitleSync } from './components/document-title-sync';
import { GradientBackground } from './components/gradient-background';
import { LanguageSync } from './components/language-sync';
import { NavigationProgress } from './components/navigation-progress';
import { PasskeyPreviewSwitcher } from './components/passkey-preview-switcher';
import { i18nReady } from './i18n';
import { useTranslation } from './i18n/translation';
import { useBootstrapStore } from './stores/bootstrap-store';
import { defaultLanguage, htmlLanguageFor } from '@floway-dev/web-i18n';
import { AppLoadingScreen } from '@floway-dev/web-ui';
import { UiTextEditorHost } from '@floway-dev/web-ui-text-editor';
import { FluentProvider, EMPTY_THEME } from '@floway-dev/web-winui';
// All application stylesheets aggregate into the single root sheet ahead of
// runtime Griffel buckets so React Router `<Links />` never unmounts a route's
// CSS while `usePageFrames` holds its leaving frame on screen, and cascade
// order stays independent of navigation history. Heavy on-demand features
// (`monaco`, `overlayscrollbars`, `ui-text-editor`) stay behind dynamic
// `import()`, where Vite keeps their stylesheets mounted permanently.
import './global.css';
import 'virtual:floway-winui.css';
import '@floway-dev/web-ui/calendar-range.css';
import './components/groups/group-avatar.css';
import './components/access-control/scope-expression.css';
import './components/monitoring/time-range.css';

const RootErrorView = lazy(() => import('./components/root-error-view'));

// Fonts are fetched in CORS mode whatever the crossOrigin value, and a preload
// whose mode disagrees with the real request is fetched twice.
// https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/preload#cors-enabled_fetches
// The version query isolates the cross-origin response from a bare-path Azure
// CDN cache entry stored with docs.azure.cn as its sole allowed origin and no
// `Vary: Origin`.
// Only the mirror is warmed. ./global.css names learn.microsoft.com behind it as
// a second source, and preloading that too would spend a second megabyte on
// every visit to save a fraction of the visits where the mirror is unreachable.
const SEGOE_UI_VARIABLE_MIRROR_URL = 'https://docs.azure.cn/static/third-party/SegoeUIVariable/SegoeUI-VF.ttf?floway-vf=2.02';

export const links: Route.LinksFunction = () => [
  { rel: 'icon', type: 'image/svg+xml', href: flowayLogoUrl },
  { rel: 'preconnect', href: 'https://docs.azure.cn', crossOrigin: 'anonymous' },
  { rel: 'preload', as: 'font', type: 'font/ttf', href: SEGOE_UI_VARIABLE_MIRROR_URL, crossOrigin: 'anonymous' },
];

// Both the active locale catalog and bootstrap metadata are fetched before the
// first route renders, in parallel so the boot screen pays a single round-trip.
export async function clientLoader() {
  const results = await Promise.allSettled([
    i18nReady,
    useBootstrapStore.getState().load(),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
  return null;
}

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang={htmlLanguageFor(defaultLanguage)}>
      <head>
        <meta charSet="utf-8" />
        <meta name="darkreader-lock" content="true" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* A deployed instance is one operator's console, not a public site. */}
        <meta name="robots" content="noindex" />
        <meta name="theme-color" content="#f5f5f5" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#111111" media="(prefers-color-scheme: dark)" />
        <title>Floway</title>
        {/* Inlined before `<Links />` because it has to be true before the cached
            stylesheet arrives, and the unified root stylesheet emitted by
            `<Links />` must follow it in document order. See ./critical.css.ts. */}
        <style>{criticalCss}</style>
        <Links />
      </head>
      <body className="text-[14px]">
        {/* Fluent theme tokens are shipped statically on `:root` inside the
            cached WinUI stylesheet, so FluentProvider emits no inline 20 KiB
            `<style>` block during prerender or runtime theme switching. */}
        <FluentProvider theme={EMPTY_THEME}>
          <LanguageSync />
          <UiTextEditorHost />
          <GradientBackground>{children}</GradientBackground>
        </FluentProvider>
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return (
    <>
      <NavigationProgress />
      <DocumentTitleSync />
      <Outlet />
      <PasskeyPreviewSwitcher />
    </>
  );
}

export function HydrateFallback() {
  const { t } = useTranslation();
  return <AppLoadingScreen label={t('common.loading')} />;
}

// The prerendered HTML carries HydrateFallback's boot screen, so rendering the
// error tree during hydration itself is a mismatch React recovers from by
// rebuilding the page. Hydrating the fallback and showing the failure on the
// next pass keeps that exchange one React handles.
const subscribeNever = () => () => {};
const isClient = () => true;
const isServer = () => false;
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const { t } = useTranslation();
  const hydrated = useSyncExternalStore(subscribeNever, isClient, isServer);
  const loadingScreen = <AppLoadingScreen label={t('common.loading')} />;

  if (!hydrated) return loadingScreen;

  return (
    <Suspense fallback={loadingScreen}>
      <RootErrorView error={error} />
    </Suspense>
  );
}
