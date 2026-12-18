import {
  ArrowDownload24Regular,
  Bot24Regular,
  Code24Regular,
} from '@fluentui/react-icons';
import { useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { downloadPluginSdkTarball } from './archive-io';
import type { PluginSdkMeta } from '@floway-dev/gateway-plugins-shared';
import {
  copyOutcomeIcon,
  OutcomeMessageBar,
  SETTINGS_SECTION_HEADER_CLASS,
  SectionHeader,
  SettingsCard,
  SettingsExpander,
  useCopyLabel,
  useCopyToClipboard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Text, makeStyles } = fluentComponents;

const useStyles = makeStyles({
  mutedIcon: {
    color: 'var(--winui-text-fill-secondary)',
  },
  metaRow: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
  },
  metaPipe: {
    color: 'var(--winui-text-fill-tertiary)',
    marginInline: '8px',
    userSelect: 'none',
  },
  promptBody: {
    display: 'grid',
    gap: '12px',
    justifyItems: 'start',
  },
  promptText: {
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
});

const PROMPT_COPY_KEY = 'plugin-sdk-agent-prompt';

const buildPluginSdkAgentPrompt = (origin: string): string => {
  const baseUrl = origin.replace(/\/+$/, '');
  const skillUrl = `${baseUrl}/api/plugins/sdk/skill.md`;
  return `Fetch the skill ${skillUrl} and follow its instructions to build a Floway plugin for ${baseUrl}.`;
};

export function PluginDevelopmentSection({
  onError,
  sdkError,
  sdkMeta,
}: {
  onError: (message: string | null) => void;
  sdkError: string | null;
  sdkMeta: PluginSdkMeta | null;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const [downloadingSdk, setDownloadingSdk] = useState(false);

  const agentPrompt = useMemo(
    () => buildPluginSdkAgentPrompt(window.location.origin),
    [],
  );
  const promptCopyOutcome = clipboard.outcomeFor(PROMPT_COPY_KEY);

  const handleCopyPrompt = () => {
    onError(null);
    clipboard.copy(agentPrompt, PROMPT_COPY_KEY);
  };

  const handleDownloadSdk = async () => {
    if (sdkMeta === null || downloadingSdk) return;
    setDownloadingSdk(true);
    onError(null);
    const handle = toasts.start(t('plugins.development.toast.downloadPending', { filename: sdkMeta.filename }));
    const error = await downloadPluginSdkTarball(sdkMeta);
    setDownloadingSdk(false);
    if (error !== null) {
      handle.settle();
      onError(error);
      return;
    }
    handle.succeed(t('plugins.development.toast.downloadSuccess', { filename: sdkMeta.filename }));
  };

  const shortCommit = sdkMeta?.commit.slice(0, 8) ?? '';
  const showSeparateCommit = sdkMeta !== null && shortCommit.length > 0 && !sdkMeta.version.includes(shortCommit);

  return (
    <>
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={t('plugins.development.title')} />
      </div>

      {sdkError && (
        <OutcomeMessageBar onDismiss={() => onError(null)}>{sdkError}</OutcomeMessageBar>
      )}

      {sdkMeta === null ? (
        <SettingsCard
          description={<InlineMarkdown>{t('plugins.development.unavailable')}</InlineMarkdown>}
          header={t('plugins.development.sdkTitle')}
          icon={<Code24Regular />}
          iconClassName={styles.mutedIcon}
        />
      ) : (
        <>
          <SettingsCard
            description={
              <span className={styles.metaRow}>
                <code>@floway-dev/plugin-sdk</code>
                <span aria-hidden className={styles.metaPipe}>|</span>
                <span>{sdkMeta.version}</span>
                {showSeparateCommit && (
                  <>
                    <span aria-hidden className={styles.metaPipe}>|</span>
                    <code>{shortCommit}</code>
                  </>
                )}
                <span aria-hidden className={styles.metaPipe}>|</span>
                <span>{t('plugins.development.sdkSize', { size: sdkMeta.sizeBytes })}</span>
              </span>
            }
            header={t('plugins.development.sdkTitle')}
            icon={<ArrowDownload24Regular />}
            onClick={downloadingSdk ? undefined : () => void handleDownloadSdk()}
          />

          <SettingsExpander
            description={t('plugins.development.agentPromptDescription')}
            header={t('plugins.development.agentPromptTitle')}
            icon={<Bot24Regular />}
          >
            <div className={styles.promptBody}>
              <Text block className={styles.promptText} font="monospace" size={200}>
                {agentPrompt}
              </Text>
              <Button
                appearance="secondary"
                icon={copyOutcomeIcon(promptCopyOutcome)}
                onClick={handleCopyPrompt}
              >
                {copyLabel(promptCopyOutcome, t('ui.copy.action'))}
              </Button>
            </div>
          </SettingsExpander>
        </>
      )}
    </>
  );
}
