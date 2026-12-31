import * as honoClient from 'hono/client';
import * as react from 'react';
import * as reactJsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom';
import * as reactHookForm from 'react-hook-form';
import * as zod from 'zod';

import {
  createHostImport,
  freezeHostModules,
  type HostImportFn,
  type HostWebModuleSpecifier,
} from '@floway-dev/gateway-plugins-shared';
import * as pluginContracts from '@floway-dev/plugin-contracts';
import * as pricing from '@floway-dev/pricing';
import * as upstreamShared from '@floway-dev/upstream-shared';
import * as upstreamWeb from '@floway-dev/upstream-web';
import * as upstreamVendor from '@floway-dev/upstream-web/vendor';
import * as webI18n from '@floway-dev/web-i18n';
import * as webLib from '@floway-dev/web-lib';
import * as webUi from '@floway-dev/web-ui';
import * as webUiMarkdown from '@floway-dev/web-ui/markdown';
import * as webWinui from '@floway-dev/web-winui';

const HOST_WEB_MODULES = freezeHostModules<HostWebModuleSpecifier>({
  '@floway-dev/plugin-contracts': pluginContracts,
  '@floway-dev/pricing': pricing,
  '@floway-dev/upstream-shared': upstreamShared,
  '@floway-dev/upstream-web': upstreamWeb,
  '@floway-dev/upstream-web/vendor': upstreamVendor,
  '@floway-dev/web-i18n': webI18n,
  '@floway-dev/web-lib': webLib,
  '@floway-dev/web-ui': webUi,
  '@floway-dev/web-ui/markdown': webUiMarkdown,
  '@floway-dev/web-winui': webWinui,
  'hono/client': honoClient,
  react,
  'react/jsx-runtime': reactJsxRuntime,
  'react-dom': reactDom,
  'react-hook-form': reactHookForm,
  zod,
});

export const HOST_WEB_IMPORT: HostImportFn = createHostImport(HOST_WEB_MODULES);
