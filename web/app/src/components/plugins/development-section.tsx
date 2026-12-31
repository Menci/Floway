import {
  ArrowDownload24Regular,
  Bot24Regular,
  Code24Regular,
} from '@fluentui/react-icons';
import { useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { downloadPluginSdkTarball } from './archive-io';
import { usePluginsDataStore } from './data-store';
import { usePluginSharedStyles } from './styles';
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
import { Button, Text, makeStyles } from '@floway-dev/web-winui';

const PROMPT_COPY_KEY = 'plugin-sdk-agent-prompt';

const useStyles = makeStyles({
  metaRow: { display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline' },
  promptBody: { display: 'grid', gap: '12px', justifyItems: 'start' },
  promptText: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
});

export function PluginDevelopmentSection() {
  const { t } = useTranslation();
  const styles = useStyles();
  const sharedStyles = usePluginSharedStyles();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const sdkMeta = usePluginsDataStore(state => state.sdkMeta);
  const sdkError = usePluginsDataStore(state => state.sdkError);
  const setSdkError = usePluginsDataStore(state => state.setSdkError);
  const [downloadingSdk, setDownloadingSdk] = useState(false);

  const agentPrompt = useMemo(() => {
    const baseUrl = window.location.origin.replace(/\/+$/, '');
    return `Fetch the skill ${baseUrl}/api/plugins/sdk/skill.md and follow its instructions to build a Floway plugin for ${baseUrl}.`;
  }, []);
  const promptCopyOutcome = clipboard.outcomeFor(PROMPT_COPY_KEY);

  const handleDownloadSdk = async () => {
    if (sdkMeta === null || downloadingSdk) return;
    setDownloadingSdk(true);
    setSdkError(null);
    const handle = toasts.start(t('plugins.development.toast.downloadPending', { filename: sdkMeta.filename }));
    const error = await downloadPluginSdkTarball(sdkMeta);
    setDownloadingSdk(false);
    if (error !== null) {
      handle.settle();
      setSdkError(error);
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
      {sdkError && <OutcomeMessageBar onDismiss={() => setSdkError(null)}>{sdkError}</OutcomeMessageBar>}
      {sdkMeta === null ? (
        <SettingsCard
          description={<InlineMarkdown>{t('plugins.development.unavailable')}</InlineMarkdown>}
          header={t('plugins.development.sdkTitle')}
          icon={<Code24Regular />}
          iconClassName={sharedStyles.disabledIcon}
        />
      ) : (
        <>
          <SettingsCard
            description={
              <span className={styles.metaRow}>
                <code>@floway-dev/plugin-sdk</code>
                <span aria-hidden className={sharedStyles.metaPipe}>|</span>
                <span>{sdkMeta.version}</span>
                {showSeparateCommit && (
                  <>
                    <span aria-hidden className={sharedStyles.metaPipe}>|</span>
                    <code>{shortCommit}</code>
                  </>
                )}
                <span aria-hidden className={sharedStyles.metaPipe}>|</span>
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
              <Text block className={styles.promptText} font="monospace" size={200}>{agentPrompt}</Text>
              <Button
                appearance="secondary"
                icon={copyOutcomeIcon(promptCopyOutcome)}
                onClick={() => {
                  setSdkError(null);
                  clipboard.copy(agentPrompt, PROMPT_COPY_KEY);
                }}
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
