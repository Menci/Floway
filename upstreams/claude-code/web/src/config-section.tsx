import { CheckmarkCircleRegular } from '@fluentui/react-icons';
import { useState } from 'react';
import { useFormContext } from 'react-hook-form';

import { claudeCodeApi, type ClaudeCodeRecord } from './account';
import { ClaudeCodeAccountCard } from './account-card';
import { useTranslation } from './translation';
import {
  clearPkce,
  OAuthCallbackImport,
  type UpstreamConfigSectionProps,
  type UpstreamEditorValues,
} from '@floway-dev/upstream-web';
import { OAuthAccountSection } from '@floway-dev/upstream-web/vendor';
import { callApi, errorMessage } from '@floway-dev/web-lib';
import { Textarea } from '@floway-dev/web-ui';
import { Button, Field, Spinner, Tab, TabList } from '@floway-dev/web-winui';

export function ClaudeCodeConfig(props: UpstreamConfigSectionProps<ClaudeCodeRecord>) {
  const { buildPreviewRecord, isPersisted, onPatch, readOnly, record } = props;
  const { t } = useTranslation();
  const { getValues } = useFormContext<UpstreamEditorValues>();
  const [probing, setProbing] = useState(false);
  const [tab, setTab] = useState('oauth');
  const [json, setJson] = useState('');
  const [busy, setBusy] = useState(false);
  const flowKind = tab === 'setup' ? 'setup-token' : 'oauth';
  const flowRoute = flowKind === 'setup-token' ? claudeCodeApi['setup-token'] : claudeCodeApi.oauth;

  return (
    <OAuthAccountSection
      {...props}
      kind="claude-code"
      refreshCredential={preview => callApi(() => claudeCodeApi.oauth.refresh.$post({ json: { record: preview as never } }))}
      renderAccount={({ liveRecord, runPatchAction }) => (
        <ClaudeCodeAccountCard
          onRefreshQuota={() => void runPatchAction(setProbing, preview => callApi(() => claudeCodeApi.probe.$post({ json: { record: preview as never } })))}
          probing={probing}
          readOnly={readOnly}
          record={liveRecord}
        />
      )}
      renderImport={({ close, hasAccount, setError, values }) => {
        const submitJson = async () => {
          setBusy(true);
          setError(null);
          const editorRecord = buildPreviewRecord(values);
          let result;
          try {
            JSON.parse(json);
            result = await callApi(() => claudeCodeApi.oauth.exchange.$post({
              json: { record: editorRecord as never, credentials_json: json },
            }));
          } catch (err) {
            setBusy(false);
            setError(errorMessage(err));
            return;
          }
          setBusy(false);
          if (result.error) {
            setError(result.error.message);
            return;
          }
          clearPkce('claude-code', flowKind);
          onPatch(result.data.patch, isPersisted);
          close();
          setJson('');
        };

        return (
          <>
            <TabList aria-label={t('upstreamWeb.editor.oauth.importMethod')} selectedValue={tab} onTabSelect={(_, data) => setTab(String(data.value))}>
              <Tab value="oauth">OAuth</Tab>
              <Tab value="setup">Setup Token</Tab>
              <Tab value="json">credentials.json</Tab>
            </TabList>
            {tab === 'json'
              ? <div className="grid gap-3">
                  <Field label={t('upstreamWeb.editor.oauth.credentialJson')}>
                    <Textarea className="font-mono" rows={8} value={json} onChange={(_, data) => setJson(data.value)} />
                  </Field>
                  <Button
                    appearance="primary"
                    disabledFocusable={busy}
                    icon={busy ? <Spinner size="tiny" /> : <CheckmarkCircleRegular />}
                    onClick={() => void submitJson()}
                  >
                    {hasAccount ? t('upstreamWeb.editor.oauth.reimport') : t('upstreamWeb.editor.oauth.import')}
                  </Button>
                </div>
              : <OAuthCallbackImport
                  kind="claude-code"
                  flowKind={flowKind}
                  hasAccount={hasAccount}
                  prepareKey={`${record.id}:${record.updated_at}`}
                  requestAuthorizeUrl={({ challenge, state: pkceState }) =>
                    callApi(() => flowRoute['authorize-url'].$post({
                      json: { record: buildPreviewRecord(getValues()) as never, challenge, state: pkceState },
                    }))}
                  exchangeCallback={({ code, verifier, state: pkceState }) =>
                    callApi(() => flowRoute.exchange.$post({
                      json: { record: buildPreviewRecord(values) as never, callback: { code, verifier, state: pkceState } },
                    }))}
                  onImported={patch => {
                    onPatch(patch, isPersisted);
                    close();
                  }}
                />}
          </>
        );
      }}
    />
  );
}
