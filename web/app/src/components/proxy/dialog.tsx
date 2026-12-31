import { useState } from 'react';

import { api, callApi } from '../../api/client';
import type { ProxyRecord, BackoffRow } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { ProxyBackoffPanel } from './backoff-panel';
import {
  defaultsFor,
  evaluateProxyDraft,
  parseProxyInput,
  type ProxyFormValues,
} from './config';
import { ProxyForm } from './form';
import { DialogShell, OutcomeMessageBar, useOutcomeToasts, useDiscardGuard } from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle } from '@floway-dev/web-winui';

const proxyDialogDefaults = (record: ProxyRecord | null): ProxyFormValues => {
  if (record === null) {
    return {
      config: defaultsFor('http', { host: '', port: 0, name: '' }),
      dialTimeout: '',
      name: '',
      url: null,
    };
  }
  const parsed = parseProxyInput(record.url);
  if (parsed.config === null) throw new Error(parsed.error);
  return {
    config: parsed.config,
    dialTimeout: record.dial_timeout_seconds == null ? '' : String(record.dial_timeout_seconds),
    name: record.name,
    url: record.url,
  };
};

type ProxyTestResult = { ok: true; egress_ip: string } | { ok: false; error: string };

export function ProxyDialog({ backoffs, onOpenChange, open, onSaved, record }: {
  backoffs: BackoffRow[];
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: () => Promise<void>;
  record: ProxyRecord | null;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [editingId] = useState(() => record?.id ?? null);
  const [values, setValues] = useState(() => proxyDialogDefaults(record));
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState<'save' | 'test' | null>(null);
  const saving = pending === 'save';
  const testing = pending === 'test';
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProxyTestResult | null>(null);
  const { issues, url, urlInput, timeout, canTest, canSave } = evaluateProxyDraft(values);
  const close = () => onOpenChange(false);
  const { discardConfirmation, requestClose } = useDiscardGuard({ onClose: close, values });
  const change = (patch: Partial<ProxyFormValues>) => {
    setValues(previous => ({ ...previous, ...patch }));
    setSaveError(null);
    setTestResult(null);
  };

  const save = async () => {
    setSubmitted(true);
    if (pending || !canSave) return;
    setSaveError(null);
    setPending('save');
    const body = { name: values.name.trim(), url, dial_timeout_seconds: timeout };
    const handle = toasts.start(t('proxies.toast.save.pending', { name: body.name }));
    const result = editingId === null
      ? await callApi(() => api.api.proxies.$post({ json: body }))
      : await callApi(() => api.api.proxies[':id'].$patch({ param: { id: editingId }, json: body }));
    if (result.error) {
      handle.settle();
      setSaveError(result.error.message);
      setPending(null);
      return;
    }
    close();
    handle.succeed(t('proxies.toast.save.success', { name: body.name }));
    await onSaved();
  };

  const handleTest = async () => {
    if (pending || !canTest) return;
    setPending('test');
    setTestResult(null);
    const result = await callApi(() => api.api.proxies.test.$post({
      json: {
        url,
        ...(timeout === null ? {} : { dial_timeout_seconds: timeout }),
      },
    }));
    setTestResult(result.error ? { ok: false, error: result.error.message } : result.data);
    setPending(null);
  };

  return <>{discardConfirmation}<DialogShell
    open={open}
    actions={<DialogActions>
      <Button className="!whitespace-nowrap" disabled={pending !== null} onClick={requestClose}>{t('ui.cancel')}</Button>
      <Button className="!whitespace-nowrap" disabled={!canTest || saving} disabledFocusable={testing} onClick={() => void handleTest()}>{t('proxies.actions.test')}</Button>
      <Button appearance="primary" className="!whitespace-nowrap" disabled={testing} disabledFocusable={saving} type="submit">{t('ui.save')}</Button>
    </DialogActions>}
    onOpenChange={(_, data) => {
      if (!data.open && pending === null) requestClose();
    }}
    onSubmit={() => void save()}
    title={<DialogTitle>{editingId === null ? t('proxies.addTitle') : t('proxies.editTitle')}</DialogTitle>}
  >
    {editingId !== null && <ProxyBackoffPanel backoffs={backoffs} onReset={() => void onSaved()} proxyId={editingId} />}
    <ProxyForm values={values} url={urlInput} issues={issues} submitted={submitted} onChange={change} />
    {testResult && <OutcomeMessageBar
      intent={testResult.ok ? 'success' : 'error'}
      onDismiss={() => setTestResult(null)}
      title={testResult.ok ? t('proxies.test.ok') : t('proxies.test.failed')}
    >{testResult.ok ? t('proxies.test.egressIp', { ip: testResult.egress_ip }) : testResult.error}</OutcomeMessageBar>}
    {saveError && <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>}
  </DialogShell></>;
}
