import * as honoClient from 'hono/client';
import * as react from 'react';
import * as reactJsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom';
import * as reactHookForm from 'react-hook-form';
import * as zod from 'zod';

import type { HostWebModuleSpecifier } from '@floway-dev/gateway-plugins-shared';
import * as pricing from '@floway-dev/pricing';
import * as upstreamShared from '@floway-dev/upstream-shared';
import * as upstreamWeb from '@floway-dev/upstream-web';
import * as webI18n from '@floway-dev/web-i18n';
import * as webLib from '@floway-dev/web-lib';
import * as webUi from '@floway-dev/web-ui';
import * as webUiMarkdown from '@floway-dev/web-ui/markdown';
import * as webWinui from '@floway-dev/web-winui';

const freezeNamespace = (namespace: Record<string, unknown>): Readonly<Record<string, unknown>> =>
  Object.freeze({ ...namespace });

export const HOST_WEB_MODULES: Readonly<Record<HostWebModuleSpecifier, Readonly<Record<string, unknown>>>> = Object.freeze({
  '@floway-dev/pricing': freezeNamespace(pricing),
  '@floway-dev/upstream-shared': freezeNamespace(upstreamShared),
  '@floway-dev/upstream-web': freezeNamespace(upstreamWeb),
  '@floway-dev/web-i18n': freezeNamespace(webI18n),
  '@floway-dev/web-lib': freezeNamespace(webLib),
  '@floway-dev/web-ui': freezeNamespace(webUi),
  '@floway-dev/web-ui/markdown': freezeNamespace(webUiMarkdown),
  '@floway-dev/web-winui': freezeNamespace(webWinui),
  'hono/client': freezeNamespace(honoClient),
  'react': freezeNamespace(react),
  'react/jsx-runtime': freezeNamespace(reactJsxRuntime),
  'react-dom': freezeNamespace(reactDom),
  'react-hook-form': freezeNamespace(reactHookForm),
  'zod': freezeNamespace(zod),
});
