import { useTranslation } from '../../i18n/translation';
import {
  describePluginIssue,
  pluginDescription,
  pluginDisplayName,
} from './format';
import { PluginIssuesExpander } from './issues-expander';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import { DialogShell, OutcomeMessageBar } from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import {
  Button,
  DialogActions,
  DialogTitle,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Text,
} from '@floway-dev/web-winui';

export type StagedPluginUpload =
  | { readonly phase: 'validating'; readonly fileName: string }
  | { readonly phase: 'error'; readonly error: string }
  | {
    readonly phase: 'ready';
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
}: {
  commitError: string | null;
  committing: boolean;
  existingPlugin: PluginRuntimeReport | null;
  onChooseAnother: () => void;
  onClose: () => void;
  onCommit: (upload: Extract<StagedPluginUpload, { phase: 'ready' }>) => void;
  onDismissCommitError: () => void;
  staged: StagedPluginUpload | null;
}) {
  const { t, i18n } = useTranslation();
  const isUpdate = existingPlugin !== null;
  const ready = staged?.phase === 'ready'
    ? {
        staged,
        issue: describePluginIssue(staged.report, undefined, t),
        displayName: pluginDisplayName(staged.report, i18n.language),
        description: pluginDescription(staged.report, i18n.language),
      }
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
          {ready !== null && (
            <Button
              appearance="primary"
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
        if (ready !== null && !committing) onCommit(ready.staged);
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

      {ready !== null && (
        <>
          <div className="grid gap-1">
            <Text size={400} weight="semibold">{ready.displayName}</Text>
            <Text size={200} className="text-fui-fg2">
              {existingPlugin !== null
                ? t('plugins.install.versionTransition', {
                    from: existingPlugin.version,
                    to: ready.staged.report.version,
                  })
                : ready.staged.report.version}
            </Text>
            {ready.description.length > 0 && (
              <Text size={200} className="text-fui-fg2">
                {ready.description}
              </Text>
            )}
          </div>

          {ready.issue !== null && (
            <MessageBar intent={ready.issue.tone === 'critical' ? 'error' : 'warning'}>
              <MessageBarBody>
                <MessageBarTitle>{ready.issue.title}</MessageBarTitle>
                <InlineMarkdown>{ready.issue.detail}</InlineMarkdown>
              </MessageBarBody>
            </MessageBar>
          )}

          <PluginIssuesExpander diagnostics={ready.staged.report.diagnostics} />

          {commitError && (
            <OutcomeMessageBar onDismiss={onDismissCommitError}>{commitError}</OutcomeMessageBar>
          )}
        </>
      )}
    </DialogShell>
  );
}
