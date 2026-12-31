import { CheckmarkCircleRegular, ScanTypeRegular } from '@fluentui/react-icons';
import { useState } from 'react';
import { useFormContext } from 'react-hook-form';

import { chatgptApi, type ChatGPTRecord, planLabel } from './account';
import { useTranslation } from './translation';
import { OAuthCallbackImport, type UpstreamEditorValues } from '@floway-dev/upstream-web';
import { callApi, errorMessage } from '@floway-dev/web-lib';
import { AdaptiveTime, Input, OutcomeMessageBar, SecretInput, StatusBadge, Textarea, useRefresh } from '@floway-dev/web-ui';
import {
  Button,
  Field,
  Radio,
  RadioGroup,
  Spinner,
  Tab,
  TabList,
  Text,
} from '@floway-dev/web-winui';

const requestPreview = (rawJson: string, signal: AbortSignal) =>
  callApi(() => chatgptApi.import.preview.$post({ json: { raw_json: rawJson } }, { init: { signal } }));
type PreviewCandidate = NonNullable<Awaited<ReturnType<typeof requestPreview>>['data']>['candidates'][number];

const MANUAL_FIELDS = [
  { key: 'accessToken', wire: 'access_token', secret: true, required: true },
  { key: 'refreshToken', wire: 'refresh_token', hint: 'refreshTokenHint', secret: true },
  { key: 'idToken', wire: 'id_token', secret: true },
  { key: 'accountId', wire: 'account_id' },
  { key: 'email', wire: 'email' },
  { key: 'planType', wire: 'plan_type' },
  { key: 'expiresAt', wire: 'expires_at', hint: 'expiresAtHint' },
] as const;

type ManualFieldKey = (typeof MANUAL_FIELDS)[number]['key'];
type ManualDraft = Record<ManualFieldKey, string>;
const EMPTY_MANUAL = Object.fromEntries(MANUAL_FIELDS.map(field => [field.key, ''])) as ManualDraft;

export function ChatGPTImportForm({ buildPreviewRecord, hasAccount, onImported, record, values }: {
  buildPreviewRecord: (values: UpstreamEditorValues) => Record<string, unknown>;
  hasAccount: boolean;
  onImported: (patch: { config?: unknown; state?: unknown }) => void;
  record: ChatGPTRecord;
  values: UpstreamEditorValues;
}) {
  const { t } = useTranslation();
  const { getValues } = useFormContext<UpstreamEditorValues>();
  const [tab, setTab] = useState('json');
  const [json, setJson] = useState('');
  const [preview, setPreview] = useState<{
    candidates: PreviewCandidate[];
    selected: number | null;
  } | null>(null);
  const [manual, setManual] = useState(EMPTY_MANUAL);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { refresh: runPreview, refreshing: previewing, cancel } = useRefresh(async signal => {
    const text = json.trim();
    setError(null);
    if (text.length === 0) {
      setError(t('upstreamVendors.chatgpt.editor.import.pasteFirst'));
      return;
    }
    const result = await requestPreview(text, signal);
    if (signal.aborted) return;
    if (result.error) {
      setError(result.error.message);
      return;
    }
    const { candidates } = result.data;
    const usable = candidates.filter(candidate => candidate.issues.length === 0);
    setPreview({ candidates, selected: usable.length === 1 ? usable[0].sourceIndex : null });
    if (usable.length === 0) setError(t('upstreamVendors.chatgpt.editor.import.noValidAccounts'));
  });

  // The candidate index belongs to one document, including while its preview is in flight.
  const editJson = (next: string) => {
    cancel();
    setJson(next);
    setPreview(null);
    setError(null);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    let source: Record<string, unknown>;
    try {
      if (tab === 'json') {
        const text = json.trim();
        if (text.length === 0) throw new Error(t('upstreamVendors.chatgpt.editor.import.pasteFirst'));
        if (preview === null) throw new Error(t('upstreamVendors.chatgpt.editor.import.previewFirst'));
        const candidate = preview.candidates.find(entry => entry.sourceIndex === preview.selected);
        if (!candidate || candidate.issues.length > 0) throw new Error(t('upstreamVendors.chatgpt.editor.import.selectAccount'));
        source = { json: { raw_json: text, source_index: candidate.sourceIndex } };
      } else {
        const accessToken = manual.accessToken.trim();
        if (accessToken.length === 0) throw new Error(t('upstreamVendors.chatgpt.editor.import.accessTokenRequired'));
        source = {
          manual: Object.fromEntries(MANUAL_FIELDS.map(field => [field.wire, manual[field.key].trim() || undefined])),
        };
      }
    } catch (err) {
      setBusy(false);
      setError(errorMessage(err));
      return;
    }
    const result = await callApi(() => chatgptApi.import.exchange.$post({
      json: { record: buildPreviewRecord(values), ...source } as never,
    }));
    setBusy(false);
    if (result.error) {
      setError(result.error.message);
      return;
    }
    onImported(result.data.patch);
  };

  return (
    <>
      <TabList aria-label={t('upstreamWeb.editor.oauth.importMethod')} selectedValue={tab} onTabSelect={(_, data) => { setTab(String(data.value)); setError(null); }}>
        <Tab value="json">{t('upstreamVendors.chatgpt.editor.import.tabJson')}</Tab>
        <Tab value="oauth">{t('upstreamVendors.chatgpt.editor.import.tabOAuth')}</Tab>
        <Tab value="manual">{t('upstreamVendors.chatgpt.editor.import.tabManual')}</Tab>
      </TabList>
      {tab === 'json' && (
        <div className="grid gap-3">
          <Text size={200} className="text-fui-fg2">{t('upstreamVendors.chatgpt.editor.import.jsonHint')}</Text>
          <Field label={t('upstreamWeb.editor.oauth.credentialJson')}>
            <Textarea className="font-mono" rows={8} value={json} onChange={(_, data) => editJson(data.value)} />
          </Field>
          <div>
            <Button disabledFocusable={previewing} icon={previewing ? <Spinner size="tiny" /> : <ScanTypeRegular />} onClick={() => void runPreview()}>
              {t('upstreamVendors.chatgpt.editor.import.preview')}
            </Button>
          </div>
          {preview && preview.candidates.length > 0 && (
            <Field label={t('upstreamVendors.chatgpt.editor.import.candidates')}>
              <RadioGroup value={preview.selected === null ? '' : String(preview.selected)} onChange={(_, data) => setPreview({ ...preview, selected: Number(data.value) })}>
                {preview.candidates.map(candidate => (
                  <Radio
                    disabled={candidate.issues.length > 0}
                    key={candidate.sourceIndex}
                    value={String(candidate.sourceIndex)}
                    label={
                      <div className="grid gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Text weight="semibold">
                            {candidate.name ?? candidate.email ?? t('upstreamVendors.chatgpt.editor.import.accountFallback', { index: candidate.sourceIndex + 1 })}
                          </Text>
                          {!candidate.renewable && <StatusBadge tone="warning">{t('upstreamVendors.chatgpt.editor.accessOnly')}</StatusBadge>}
                        </div>
                        <Text size={200} className="text-fui-fg3 font-mono">
                          {candidate.chatgptAccountId ?? t('upstreamVendors.chatgpt.editor.unknownAccountId')}
                        </Text>
                        <div className="flex flex-wrap gap-x-3 text-fui-fg3">
                          <Text size={200}>{planLabel(candidate) ?? t('upstreamVendors.chatgpt.editor.unknownPlan')}</Text>
                          <Text size={200}>
                            {candidate.expiresAt === null
                              ? t('upstreamVendors.chatgpt.editor.expiryUnknown')
                              : <AdaptiveTime
                                  direction="any"
                                  focusable={false}
                                  format={({ text }) => t('upstreamVendors.chatgpt.editor.expires', { time: text })}
                                  value={candidate.expiresAt}
                                />}
                          </Text>
                        </div>
                        {candidate.issues.map(issue => <Text key={issue} size={200} className="text-fui-danger-fg">{issue}</Text>)}
                      </div>
                    }
                  />
                ))}
              </RadioGroup>
            </Field>
          )}
        </div>
      )}
      {tab === 'oauth' && (
        <OAuthCallbackImport
          kind="chatgpt"
          flowKind="oauth"
          hasAccount={hasAccount}
          hint={t('upstreamVendors.chatgpt.editor.import.oauthHint')}
          prepareKey={`${record.id}:${record.updated_at}`}
          requestAuthorizeUrl={({ challenge, state }) => callApi(() => chatgptApi.oauth['authorize-url'].$post({
            json: { record: buildPreviewRecord(getValues()) as never, challenge, state },
          }))}
          exchangeCallback={({ code, verifier }) => callApi(() => chatgptApi.import.exchange.$post({
            json: { record: buildPreviewRecord(values) as never, callback: { code, verifier } },
          }))}
          onImported={onImported}
        />
      )}
      {tab === 'manual' && (
        <div className="grid gap-3">
          <Text size={200} className="text-fui-fg2">{t('upstreamVendors.chatgpt.editor.import.manualHint')}</Text>
          {MANUAL_FIELDS.map(field => {
            const Control = 'secret' in field ? SecretInput : Input;
            return (
              <Field
                key={field.key}
                label={t(`upstreamVendors.chatgpt.editor.import.${field.key}`)}
                {...('hint' in field ? { hint: t(`upstreamVendors.chatgpt.editor.import.${field.hint}`) } : {})}
                {...('required' in field ? { required: true } : {})}
              >
                <Control
                  value={manual[field.key]}
                  onChange={(_, data) => setManual(draft => ({ ...draft, [field.key]: data.value }))}
                />
              </Field>
            );
          })}
        </div>
      )}
      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
      {tab !== 'oauth' && (
        <Button appearance="primary" disabledFocusable={busy} icon={busy ? <Spinner size="tiny" /> : <CheckmarkCircleRegular />} onClick={() => void submit()}>
          {hasAccount ? t('upstreamWeb.editor.oauth.reimport') : t('upstreamWeb.editor.oauth.import')}
        </Button>
      )}
    </>
  );
}
