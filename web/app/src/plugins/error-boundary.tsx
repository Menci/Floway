import { Component, type ErrorInfo, type ReactNode } from 'react';

import { useTranslation } from '../i18n/translation';
import { recordPluginClientDiagnostic } from './client-state';
import { formatJsonPreview } from './diagnostics-list';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle, Text } = fluentComponents;

export interface PluginErrorBoundaryProps {
  readonly pluginId: string | null;
  readonly kind: string;
  readonly config: unknown;
  readonly section: 'config' | 'apiPaths';
  readonly children: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly error: Error | null;
}

function PluginRenderCrashFallback({
  config,
  error,
  kind,
  pluginId,
  section,
}: {
  config: unknown;
  error: Error;
  kind: string;
  pluginId: string | null;
  section: 'config' | 'apiPaths';
}) {
  const { t } = useTranslation();

  return (
    <div className="grid gap-3">
      <MessageBar intent="error" layout="multiline">
        <MessageBarBody>
          <MessageBarTitle>{t('plugins.errorBoundary.title')}</MessageBarTitle>
          {t('plugins.errorBoundary.description', { kind, pluginId: pluginId ?? kind })}
        </MessageBarBody>
      </MessageBar>
      <div className="grid gap-1">
        <Text size={200} weight="semibold" className="text-fui-fg2">
          {t('plugins.errorBoundary.stackLabel')}
        </Text>
        <div className="text-[12px]">
          <pre className="m-0 overflow-auto max-h-[180px] rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider bg-fui-bg2 p-2.5 text-fui-fg2 whitespace-pre-wrap break-all">
            {error.stack ?? error.message}
          </pre>
        </div>
      </div>
      {section === 'config' && (
        <div className="grid gap-1">
          <Text size={200} weight="semibold" className="text-fui-fg2">
            {t('plugins.errorBoundary.configPreview')}
          </Text>
          <div className="text-[12px]">
            <pre className="m-0 overflow-auto max-h-[280px] rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider bg-fui-bg2 p-3 text-fui-fg2 whitespace-pre-wrap break-all">
              {formatJsonPreview(config)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}

export class PluginErrorBoundary extends Component<PluginErrorBoundaryProps, PluginErrorBoundaryState> {
  override state: PluginErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): PluginErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const owner = this.props.pluginId;
    if (owner === null) return;
    const details = [error.stack, info.componentStack].filter(
      (part): part is string => typeof part === 'string' && part.trim().length > 0,
    );
    recordPluginClientDiagnostic(owner, {
      side: 'web',
      severity: 'error',
      code: 'WEB_RENDER_CRASH',
      message: error.message || 'Plugin component threw during render.',
      ...(details.length > 0 ? { detail: details.join('\n') } : {}),
    });
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <PluginRenderCrashFallback
          config={this.props.config}
          error={this.state.error}
          kind={this.props.kind}
          pluginId={this.props.pluginId}
          section={this.props.section}
        />
      );
    }
    return this.props.children;
  }
}
