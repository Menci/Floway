import { ArrowClockwiseRegular } from '@fluentui/react-icons';
import { useState } from 'react';
import { useWatch } from 'react-hook-form';

import { chatgptApi, type ChatGPTRecord } from './account';
import { ChatGPTAccountCard } from './account-card';
import { ChatGPTImportForm } from './import';
import { useTranslation } from './translation';
import {
  ReadyToSaveHint,
  type UpstreamConfigSectionProps,
  type UpstreamEditorValues,
} from '@floway-dev/upstream-web';
import { callApi } from '@floway-dev/web-lib';
import { OutcomeMessageBar } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Spinner } = fluentComponents;

export function ChatGPTConfig({
  buildPreviewRecord,
  isPersisted,
  onPatch,
  readOnly,
  record,
}: UpstreamConfigSectionProps<ChatGPTRecord>) {
  const { t } = useTranslation();
  const values = useWatch<UpstreamEditorValues>() as UpstreamEditorValues;
  const config = values.config as ChatGPTRecord['config'];
  const state = values.state as ChatGPTRecord['state'];
  const hasAccount = config.accounts.length > 0;
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState(!hasAccount);
  const [error, setError] = useState<string | null>(null);

  const refreshCredential = async () => {
    setRefreshing(true);
    setError(null);
    const result = await callApi(() => chatgptApi.oauth.refresh.$post({
      json: { record: buildPreviewRecord(values) as never },
    }));
    setRefreshing(false);
    if (result.error) { setError(result.error.message); return; }
    onPatch(result.data.patch, isPersisted);
  };

  const liveRecord: ChatGPTRecord = { ...record, kind: 'chatgpt', config, state };

  return <div className="grid gap-4">
    {hasAccount && <ChatGPTAccountCard readOnly={readOnly} record={liveRecord} />}
    {hasAccount && !readOnly && !isPersisted && <ReadyToSaveHint kind="chatgpt" />}
    {hasAccount && !readOnly && <div className="flex flex-wrap items-center gap-2">
      <Button appearance="primary" disabledFocusable={refreshing} icon={refreshing ? <Spinner size="tiny" /> : <ArrowClockwiseRegular />} onClick={() => void refreshCredential()}>
        {t('upstreams.editor.oauth.refresh')}
      </Button>
      <Button onClick={() => setOpen(value => !value)}>{open ? t('common.cancel') : t('upstreams.editor.oauth.reimport')}</Button>
    </div>}
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    {open && !readOnly && <ChatGPTImportForm
      buildPreviewRecord={buildPreviewRecord}
      hasAccount={hasAccount}
      onImported={patch => { onPatch(patch, isPersisted); setOpen(false); }}
      record={liveRecord}
    />}
  </div>;
}
