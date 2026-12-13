import { ArrowClockwiseRegular, CheckmarkCircleRegular } from '@fluentui/react-icons';
import { useState } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';

import { claudeCodeApi, type ClaudeCodeRecord } from './account';
import { ClaudeCodeAccountCard } from './account-card';
import { useTranslation } from './translation';
import {
  clearPkce,
  OAuthCallbackImport,
  ReadyToSaveHint,
  type UpstreamConfigSectionProps,
  type UpstreamEditorValues,
} from '@floway-dev/upstream-web';
import { callApi, errorMessage } from '@floway-dev/web-lib';
import { OutcomeMessageBar, Textarea } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Field, Spinner, Tab, TabList } = fluentComponents;

export function ClaudeCodeConfig({
  buildPreviewRecord,
  isPersisted,
  onPatch,
  readOnly,
  record,
}: UpstreamConfigSectionProps<ClaudeCodeRecord>) {
  const { t } = useTranslation();
  const { getValues } = useFormContext<UpstreamEditorValues>();
  const values = useWatch<UpstreamEditorValues>() as UpstreamEditorValues;
  const config = values.config as ClaudeCodeRecord['config'];
  const state = values.state as ClaudeCodeRecord['state'];
  const hasAccount = config.accounts.length > 0;
  const [refreshing, setRefreshing] = useState(false);
  const [probing, setProbing] = useState(false);
  const [open, setOpen] = useState(!hasAccount);
  const [tab, setTab] = useState('oauth');
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const flowKind = tab === 'setup' ? 'setup-token' : 'oauth';

  const refreshCredential = async () => {
    setRefreshing(true);
    setError(null);
    const result = await callApi(() => claudeCodeApi.oauth.refresh.$post({
      json: { record: buildPreviewRecord(values) as never },
    }));
    setRefreshing(false);
    if (result.error) { setError(result.error.message); return; }
    onPatch(result.data.patch, isPersisted);
  };

  const probeQuota = async () => {
    setProbing(true);
    setError(null);
    const result = await callApi(() => claudeCodeApi.probe.$post({
      json: { record: buildPreviewRecord(values) as never },
    }));
    setProbing(false);
    if (result.error) { setError(result.error.message); return; }
    onPatch(result.data.patch, isPersisted);
  };

  // The credentials.json tab keeps its own submit: it posts the pasted
  // document verbatim to the claude-code oauth exchange, so the only local
  // validation is that the document parses as JSON.
  const submitJson = async () => {
    setBusy(true); setError(null);
    const editorRecord = buildPreviewRecord(values);
    let result;
    try {
      JSON.parse(json);
      result = await callApi(() => claudeCodeApi.oauth.exchange.$post({
        json: { record: editorRecord as never, credentials_json: json },
      }));
    } catch (err) {
      setBusy(false); setError(errorMessage(err)); return;
    }
    setBusy(false);
    if (result.error) { setError(result.error.message); return; }
    clearPkce('claude-code', flowKind);
    onPatch(result.data.patch, isPersisted);
    setOpen(false); setJson('');
  };

  const liveRecord: ClaudeCodeRecord = { ...record, kind: 'claude-code', config, state };

  return <div className="grid gap-4">
    {hasAccount && <ClaudeCodeAccountCard
      onRefreshQuota={() => void probeQuota()}
      probing={probing}
      readOnly={readOnly}
      record={liveRecord}
    />}
    {hasAccount && !readOnly && !isPersisted && <ReadyToSaveHint kind="claude-code" />}
    {hasAccount && !readOnly && <div className="flex flex-wrap items-center gap-2">
      <Button appearance="primary" disabledFocusable={refreshing} icon={refreshing ? <Spinner size="tiny" /> : <ArrowClockwiseRegular />} onClick={() => void refreshCredential()}>
        {t('upstreamWeb.editor.oauth.refresh')}
      </Button>
      <Button onClick={() => setOpen(value => !value)}>{open ? t('ui.cancel') : t('upstreamWeb.editor.oauth.reimport')}</Button>
    </div>}
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    {open && !readOnly && <>
      <TabList aria-label={t('upstreamWeb.editor.oauth.importMethod')} selectedValue={tab} onTabSelect={(_, data) => setTab(String(data.value))}>
        <Tab value="oauth">OAuth</Tab>
        <Tab value="setup">Setup Token</Tab>
        <Tab value="json">credentials.json</Tab>
      </TabList>
      {tab === 'json'
        ? <div className="grid gap-3">
            <Field label={t('upstreamWeb.editor.oauth.credentialJson')}><Textarea className="font-mono" rows={8} value={json} onChange={(_, data) => setJson(data.value)} /></Field>
            <Button appearance="primary" disabledFocusable={busy} icon={busy ? <Spinner size="tiny" /> : <CheckmarkCircleRegular />} onClick={() => void submitJson()}>
              {hasAccount ? t('upstreamWeb.editor.oauth.reimport') : t('upstreamWeb.editor.oauth.import')}
            </Button>
          </div>
        : <OAuthCallbackImport
            kind="claude-code"
            flowKind={flowKind}
            hasAccount={hasAccount}
            prepareKey={`${record.id}:${record.updated_at}`}
            requestAuthorizeUrl={({ challenge, state: pkceState }) => {
              const body = { record: buildPreviewRecord(getValues()) as never, challenge, state: pkceState };
              return flowKind === 'setup-token'
                ? callApi(() => claudeCodeApi['setup-token']['authorize-url'].$post({ json: body }))
                : callApi(() => claudeCodeApi.oauth['authorize-url'].$post({ json: body }));
            }}
            exchangeCallback={({ code, verifier, state: pkceState }) => {
              const editorRecord = buildPreviewRecord(values) as never;
              return flowKind === 'setup-token'
                ? callApi(() => claudeCodeApi['setup-token'].exchange.$post({
                    json: { record: editorRecord, callback: { code, verifier, state: pkceState } },
                  }))
                : callApi(() => claudeCodeApi.oauth.exchange.$post({
                    json: { record: editorRecord, callback: { code, verifier, state: pkceState } },
                  }));
            }}
            onImported={patch => { onPatch(patch, isPersisted); setOpen(false); }}
          />}
    </>}
  </div>;
}
