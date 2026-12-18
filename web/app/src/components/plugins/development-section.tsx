import {
  ArrowDownloadRegular,
  Bot24Regular,
  Code24Regular,
  DocumentText24Regular,
} from '@fluentui/react-icons';
import { useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  buildPluginSdkAgentPrompt,
  downloadPluginSdkSkill,
  downloadPluginSdkTarball,
} from './sdk';
import type { PluginSdkMeta } from '@floway-dev/gateway-plugins-shared';
import {
  copyOutcomeIcon,
  SETTINGS_SECTION_HEADER_CLASS,
  SectionHeader,
  SettingsCard,
  SettingsExpander,
  useCopyLabel,
  useCopyToClipboard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Spinner, Text, makeStyles } = fluentComponents;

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
  // Same WinUI Expander solid-fill frame used by `CodeBlock`, keeping the
  // preview legible over the expander body without duplicating the header copy bar.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L5
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L46
  promptFrame: {
    backgroundColor: 'var(--winui-solid-background-fill-tertiary)',
    border: '1px solid var(--winui-control-stroke-default)',
    borderRadius: 'var(--winui-control-corner-radius)',
    overflow: 'hidden',
  },
  promptScroll: {
    maxHeight: '340px',
  },
  promptPre: {
    margin: 0,
    padding: '12px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
});

const PROMPT_COPY_KEY = 'plugin-sdk-agent-prompt';

export function PluginDevelopmentSection({
  onError,
  sdkMeta,
}: {
  onError: (message: string | null) => void;
  sdkMeta: PluginSdkMeta | null;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const [downloadingSdk, setDownloadingSdk] = useState(false);
  const [downloadingSkill, setDownloadingSkill] = useState(false);

  const agentPrompt = useMemo(
    () => (sdkMeta === null ? null : buildPluginSdkAgentPrompt(window.location.origin, sdkMeta)),
    [sdkMeta],
  );
  const promptCopyOutcome = clipboard.outcomeFor(PROMPT_COPY_KEY);

  const handleCopyPrompt = () => {
    if (agentPrompt === null) return;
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

  const handleDownloadSkill = async () => {
    if (downloadingSkill) return;
    setDownloadingSkill(true);
    onError(null);
    const handle = toasts.start(t('plugins.development.toast.downloadPending', { filename: 'SKILL.md' }));
    const error = await downloadPluginSdkSkill();
    setDownloadingSkill(false);
    if (error !== null) {
      handle.settle();
      onError(error);
      return;
    }
    handle.succeed(t('plugins.development.toast.downloadSuccess', { filename: 'SKILL.md' }));
  };

  const shortCommit = sdkMeta?.commit.slice(0, 8) ?? '';
  const showSeparateCommit = sdkMeta !== null && shortCommit.length > 0 && !sdkMeta.version.includes(shortCommit);

  return (
    <>
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={t('plugins.development.title')} />
      </div>

      {sdkMeta === null ? (
        <SettingsCard
          description={<InlineMarkdown>{t('plugins.development.unavailable')}</InlineMarkdown>}
          header={t('plugins.development.sdkTitle')}
          icon={<Code24Regular />}
          iconClassName={styles.mutedIcon}
        />
      ) : (
        <>
          <SettingsExpander
            action={
              <Button
                appearance="secondary"
                icon={copyOutcomeIcon(promptCopyOutcome)}
                onClick={handleCopyPrompt}
              >
                {copyLabel(promptCopyOutcome, t('ui.copy.action'))}
              </Button>
            }
            description={<InlineMarkdown>{t('plugins.development.agentPromptDescription')}</InlineMarkdown>}
            header={t('plugins.development.agentPromptTitle')}
            icon={<Bot24Regular />}
          >
            <div className={styles.promptFrame}>
              <ScrollArea axes="vertical" className={styles.promptScroll}>
                <Text as="pre" block className={styles.promptPre} font="monospace" size={200}>
                  {agentPrompt}
                </Text>
              </ScrollArea>
            </div>
          </SettingsExpander>

          <SettingsCard
            action={
              <Button
                appearance="secondary"
                disabledFocusable={downloadingSdk}
                icon={downloadingSdk ? <Spinner size="tiny" /> : <ArrowDownloadRegular />}
                onClick={() => void handleDownloadSdk()}
              >
                {t('plugins.actions.download')}
              </Button>
            }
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
            icon={<Code24Regular />}
          />

          <SettingsCard
            action={
              <Button
                appearance="secondary"
                disabledFocusable={downloadingSkill}
                icon={downloadingSkill ? <Spinner size="tiny" /> : <ArrowDownloadRegular />}
                onClick={() => void handleDownloadSkill()}
              >
                {t('plugins.actions.download')}
              </Button>
            }
            description={<InlineMarkdown>{t('plugins.development.skillDescription')}</InlineMarkdown>}
            header={t('plugins.development.skillTitle')}
            icon={<DocumentText24Regular />}
          />
        </>
      )}
    </>
  );
}
