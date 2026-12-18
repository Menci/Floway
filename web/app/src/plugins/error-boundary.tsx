import { DismissCircle24Regular } from '@fluentui/react-icons';
import { Component, type ErrorInfo, type ReactNode } from 'react';

import { useTranslation } from '../i18n/translation';
import { recordWebPluginClientDiagnostic } from './client-state';
import { PluginConfigPreview } from './config-preview';
import { SETTINGS_PAGE_CLASS, SettingsExpander } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle, Text, makeStyles } = fluentComponents;

const useStyles = makeStyles({
  stack: {
    margin: 0,
    maxHeight: '180px',
    overflow: 'auto',
    padding: '12px 16px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--winui-text-fill-secondary)',
  },
});

interface PluginErrorBoundaryProps {
  readonly pluginId: string;
  readonly kind: string;
  readonly configPreview?: unknown;
  readonly children: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly error: Error | null;
}

function PluginRenderCrashFallback({
  configPreview,
  error,
}: {
  configPreview?: unknown;
  error: Error;
}) {
  const { t } = useTranslation();
  const styles = useStyles();

  return (
    <div className="grid gap-3">
      <MessageBar intent="error">
        <MessageBarBody>
          <MessageBarTitle>{t('plugins.errorBoundary.title')}</MessageBarTitle>
          {t('plugins.errorBoundary.description')}
        </MessageBarBody>
      </MessageBar>
      <div className={SETTINGS_PAGE_CLASS}>
        <SettingsExpander contentFlush defaultOpen header={t('plugins.detail.issues')} icon={<DismissCircle24Regular />}>
          <Text as="pre" block className={styles.stack} font="monospace" size={200}>
            {error.stack ?? error.message}
          </Text>
        </SettingsExpander>
        {configPreview !== undefined && (
          <PluginConfigPreview label={t('plugins.errorBoundary.configPreview')} value={configPreview} />
        )}
      </div>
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
    const details = [error.stack, info.componentStack].filter(
      (part): part is string => typeof part === 'string' && part.trim().length > 0,
    );
    recordWebPluginClientDiagnostic(this.props.pluginId, {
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
          configPreview={this.props.configPreview}
          error={this.state.error}
        />
      );
    }
    return this.props.children;
  }
}
