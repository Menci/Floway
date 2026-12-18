import { DismissCircle24Regular, ErrorCircle24Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { formatDiagnosticsSummary, PluginDiagnosticsList } from '../../plugins/diagnostics-list';
import { describePluginIssue } from './status';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import { DialogShell, OutcomeMessageBar, SettingsExpander } from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { fluentComponents } from '@floway-dev/web-winui';

const {
  Button,
  DialogActions,
  DialogTitle,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Text,
} = fluentComponents;

export type StagedPluginUpload =
  | { readonly phase: 'validating'; readonly fileName: string }
  | { readonly phase: 'error'; readonly fileName: string; readonly error: string }
  | {
    readonly phase: 'ready';
    readonly fileName: string;
    readonly bytes: ArrayBuffer;
    readonly report: PluginRuntimeReport;
  };

export function PluginInstallDialog({
  commitError,
  committing,
  existingPlugin,
  onChooseAnother,
  onClose,
  onCommit,
  onDismissCommitError,
  staged,
  supported,
}: {
  commitError: string | null;
  committing: boolean;
  existingPlugin: PluginRuntimeReport | null;
  onChooseAnother: () => void;
  onClose: () => void;
  onCommit: () => void;
  onDismissCommitError: () => void;
  staged: StagedPluginUpload | null;
  supported: boolean;
}) {
  const { t } = useTranslation();
  const isUpdate = existingPlugin !== null;
  const issue = staged?.phase === 'ready'
    ? describePluginIssue(staged.report, undefined, t)
    : null;

  return (
    <DialogShell
      actions={
        <DialogActions>
          <Button disabled={committing} onClick={onClose}>
            {t('ui.cancel')}
          </Button>
          {staged?.phase === 'error' && (
            <Button appearance="primary" onClick={onChooseAnother}>
              {t('plugins.actions.chooseAnother')}
            </Button>
          )}
          {staged?.phase === 'ready' && (
            <Button
              appearance="primary"
              disabled={!supported}
              disabledFocusable={committing}
              icon={committing ? <Spinner size="tiny" /> : undefined}
              type="submit"
            >
              {t(isUpdate ? 'plugins.actions.update' : 'plugins.actions.install')}
            </Button>
          )}
        </DialogActions>
      }
      onOpenChange={(_, data) => {
        if (!data.open && !committing) onClose();
      }}
      onSubmit={() => {
        if (staged?.phase === 'ready' && supported && !committing) onCommit();
      }}
      open={staged !== null}
      title={
        <DialogTitle>
          {t(isUpdate ? 'plugins.install.updateTitle' : 'plugins.install.title')}
        </DialogTitle>
      }
    >
      {staged?.phase === 'validating' && (
        <div className="inline-flex items-center gap-2">
          <Spinner size="tiny" />
          <Text size={300} className="text-fui-fg2">
            {t('plugins.install.validating', { name: staged.fileName })}
          </Text>
        </div>
      )}

      {staged?.phase === 'error' && (
        <OutcomeMessageBar>{staged.error}</OutcomeMessageBar>
      )}

      {staged?.phase === 'ready' && (
        <>
          <div className="grid gap-1">
            <Text size={400} weight="semibold">{staged.report.name}</Text>
            <Text size={200} className="text-fui-fg2">
              {existingPlugin !== null
                ? t('plugins.install.versionTransition', {
                    from: existingPlugin.version,
                    to: staged.report.version,
                  })
                : staged.report.version}
            </Text>
            {staged.report.manifest?.description && (
              <Text size={200} className="text-fui-fg2">
                {staged.report.manifest.description}
              </Text>
            )}
          </div>

          {issue !== null && (
            <MessageBar intent={issue.tone === 'critical' ? 'error' : 'warning'}>
              <MessageBarBody>
                <MessageBarTitle>{issue.title}</MessageBarTitle>
                <InlineMarkdown>{issue.detail}</InlineMarkdown>
              </MessageBarBody>
            </MessageBar>
          )}

          {staged.report.diagnostics.length > 0 && (
            <SettingsExpander
              contentFlush
              defaultOpen
              description={formatDiagnosticsSummary(staged.report.diagnostics, t)}
              header={t('plugins.detail.issues')}
              icon={staged.report.diagnostics.some(item => item.severity === 'error')
                ? <DismissCircle24Regular />
                : <ErrorCircle24Regular />}
            >
              <PluginDiagnosticsList diagnostics={staged.report.diagnostics} />
            </SettingsExpander>
          )}

          {commitError && (
            <OutcomeMessageBar onDismiss={onDismissCommitError}>{commitError}</OutcomeMessageBar>
          )}
        </>
      )}
    </DialogShell>
  );
}
