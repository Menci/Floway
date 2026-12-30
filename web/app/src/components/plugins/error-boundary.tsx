import { Component, type ErrorInfo, type ReactNode } from 'react';

import { useTranslation } from '../../i18n/translation';
import { recordWebPluginClientDiagnostic } from '../../plugins/client-state';
import { PluginConfigPreview } from './config-preview';
import { PluginIssuesExpander } from './issues-expander';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import { SETTINGS_PAGE_CLASS } from '@floway-dev/web-ui';
import { MessageBar, MessageBarBody, MessageBarTitle } from '@floway-dev/web-winui';

interface PluginErrorBoundaryProps {
  readonly pluginId: string;
  readonly configPreview?: unknown;
  readonly showIssues?: boolean;
  readonly children: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly diagnostic: PluginDiagnosticItem | null;
}

const buildRenderCrashDiagnostic = (
  error: Error,
  componentStack?: string | null,
): PluginDiagnosticItem => {
  const details = [error.stack, componentStack].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  return {
    side: 'web',
    severity: 'error',
    code: 'WEB_RENDER_CRASH',
    message: error.message || 'Plugin component threw during render.',
    ...(details.length > 0 ? { detail: details.join('\n') } : {}),
  };
};

function PluginRenderCrashFallback({
  configPreview,
  diagnostic,
  showIssues,
}: {
  configPreview?: unknown;
  diagnostic: PluginDiagnosticItem;
  showIssues: boolean;
}) {
  const { t } = useTranslation();
  const description = configPreview !== undefined
    ? t('plugins.errorBoundary.description')
    : t('plugins.errorBoundary.descriptionNoPreview');

  const banner = (
    <MessageBar intent="error">
      <MessageBarBody>
        <MessageBarTitle>{t('plugins.errorBoundary.title')}</MessageBarTitle>
        {description}
      </MessageBarBody>
    </MessageBar>
  );

  if (!showIssues && configPreview === undefined) {
    return banner;
  }

  return (
    <div className="grid gap-3">
      {banner}
      <div className={SETTINGS_PAGE_CLASS}>
        {showIssues && <PluginIssuesExpander diagnostics={[diagnostic]} />}
        {configPreview !== undefined && (
          <PluginConfigPreview value={configPreview} />
        )}
      </div>
    </div>
  );
}

export class PluginErrorBoundary extends Component<PluginErrorBoundaryProps, PluginErrorBoundaryState> {
  override state: PluginErrorBoundaryState = { diagnostic: null };

  static getDerivedStateFromError(error: unknown): PluginErrorBoundaryState {
    const normalized = error instanceof Error ? error : new Error(String(error));
    return {
      diagnostic: buildRenderCrashDiagnostic(normalized),
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const diagnostic = buildRenderCrashDiagnostic(error, info.componentStack);
    this.setState({ diagnostic });
    recordWebPluginClientDiagnostic(this.props.pluginId, diagnostic);
  }

  override render(): ReactNode {
    if (this.state.diagnostic !== null) {
      return (
        <PluginRenderCrashFallback
          configPreview={this.props.configPreview}
          diagnostic={this.state.diagnostic}
          showIssues={this.props.showIssues ?? true}
        />
      );
    }
    return this.props.children;
  }
}
