import { PlugConnectedRegular } from '@fluentui/react-icons';
import { useEffect, useRef, useState } from 'react';
import { Controller, useFormContext, useWatch } from 'react-hook-form';

import { copilotApi, type CopilotRecord, type DeviceFlowStart } from './quota';
import { CopilotQuotaCard } from './quota-card';
import { useTranslation } from './translation';
import {
  ReadyToSaveHint,
  UpstreamKindIcon,
  type UpstreamConfigSectionProps,
  type UpstreamEditorValues,
} from '@floway-dev/upstream-web';
import { callApi } from '@floway-dev/web-lib';
import { Input, OutcomeMessageBar, infoLabelSlot } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Field, Link, Spinner, Text } = fluentComponents;

// OAuth 2.0 device flow slow_down increases the current polling interval by five seconds.
// https://www.rfc-editor.org/rfc/rfc8628#section-3.5
const DEVICE_FLOW_SLOW_DOWN_SECONDS = 5;

type CopilotFormValues = UpstreamEditorValues<CopilotRecord['config'], CopilotRecord['state']>;

function AccountSummary({ subtitle, title }: {
  subtitle: string;
  title: string;
}) {
  return <div className="flex items-center gap-3 min-w-0">
    <UpstreamKindIcon kind="copilot" className="h-8 w-8" />
    <div className="grid gap-0.5 min-w-0">
      <Text block weight="semibold" truncate wrap={false}>{title}</Text>
      <Text block size={200} className="text-fui-fg2" truncate wrap={false}>{subtitle}</Text>
    </div>
  </div>;
}

export function CopilotConfig({
  buildPreviewRecord,
  isPersisted,
  onPatch,
  readOnly,
  record,
}: UpstreamConfigSectionProps<CopilotRecord>) {
  const { t } = useTranslation();
  const { control } = useFormContext<CopilotFormValues>();
  const values = useWatch<UpstreamEditorValues>() as UpstreamEditorValues;
  const config = values.config as CopilotRecord['config'];
  const githubHostEmpty = config.githubHost.trim() === '';
  const [flow, setFlow] = useState<DeviceFlowStart | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  // A tick that has already fired holds no timer id, so clearing the timer
  // cannot end the loop on its own; the recursion reads this after every await.
  const cancelled = useRef(false);
  const stop = () => { if (timer.current !== null) window.clearTimeout(timer.current); timer.current = null; };

  const poll = async (deviceCode: string, interval: number, secondsLeft: number) => {
    const result = await callApi(() => copilotApi.oauth['device-login'].poll.$post({
      json: { record: buildPreviewRecord(values) as never, deviceCode },
    }));
    if (cancelled.current) return;
    if (result.error) {
      // Only a reply that says nothing about the device code is worth
      // repeating; any other status carries GitHub's verdict on the code, and
      // `expired_token` and `access_denied` are terminal.
      // https://www.rfc-editor.org/rfc/rfc8628#section-3.5
      const transient = result.error.status === 0 || result.error.status === 502;
      if (!transient || secondsLeft <= 0) { setBusy(false); setFlow(null); setError(result.error.message); return; }
      timer.current = window.setTimeout(() => void pollRef.current(deviceCode, interval, secondsLeft - interval), interval * 1000);
      return;
    }
    if (result.data.status === 'complete') { setBusy(false); onPatch(result.data.patch, isPersisted); return; }
    if (result.data.status === 'slow_down') {
      const next = interval + DEVICE_FLOW_SLOW_DOWN_SECONDS;
      timer.current = window.setTimeout(() => void pollRef.current(deviceCode, next, secondsLeft - next), next * 1000);
      return;
    }
    timer.current = window.setTimeout(() => void pollRef.current(deviceCode, interval, secondsLeft - interval), interval * 1000);
  };

  // A flow outlives the render that armed it — its code lives a quarter of an
  // hour, and the form goes on being edited meanwhile — so every tick must
  // enter the newest closure and send the upstream as it now reads.
  const pollRef = useRef(poll);
  // eslint-disable-next-line react-hooks/refs -- Carrying the newest render's request body to a loop that outlives the render that armed it.
  pollRef.current = poll;

  // Armed from `flow`, not from the click that opened one: the panel draws the
  // code, the link and the spinner from `flow` alone, so a remount must
  // re-schedule the tick rather than show a live code with nothing polling it.
  useEffect(() => {
    cancelled.current = false;
    if (flow) timer.current = window.setTimeout(() => void pollRef.current(flow.device_code, flow.interval, flow.expires_in - flow.interval), flow.interval * 1000);
    return () => { cancelled.current = true; stop(); };
  }, [flow]);

  const start = async () => {
    stop(); setBusy(true); setError(null);
    const result = await callApi(() => copilotApi.oauth['device-login'].start.$post({
      json: { record: buildPreviewRecord(values) as never },
    }));
    if (cancelled.current) return;
    if (result.error) { setBusy(false); setError(result.error.message); return; }
    setFlow(result.data);
  };

  return <div className="grid gap-3">
    <Field label={{ children: infoLabelSlot(t('upstreamVendors.copilot.editor.githubHost'), t('upstreamVendors.copilot.editor.githubHostHint')) }}>
      <Controller
        control={control}
        name="config.githubHost"
        render={({ field }) => <Input
          className="font-mono"
          name={field.name}
          onBlur={field.onBlur}
          onChange={(_, data) => field.onChange(data.value)}
          readOnly={readOnly || busy || flow !== null || Boolean(config.user.login)}
          ref={field.ref}
          required
          value={field.value}
        />}
      />
    </Field>
    {config.user.login
      ? <>
          <AccountSummary title={config.user.name ?? config.user.login} subtitle={`${config.githubHost}/${config.user.login}`} />
          {isPersisted ? <CopilotQuotaCard readOnly={readOnly} record={record} /> : !readOnly && <ReadyToSaveHint kind="copilot" />}
        </>
      : <>
          {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
          {!readOnly && (!flow ? <Button appearance="primary" disabled={githubHostEmpty} disabledFocusable={busy} icon={busy ? <Spinner size="tiny" /> : <PlugConnectedRegular />} onClick={() => void start()}>{t('upstreamVendors.copilot.editor.connect')}</Button> : <>
            <Text size={200} className="text-fui-fg2">{t('upstreamVendors.copilot.editor.deviceCode')}</Text>
            <code className="mono-display tracking-[0.25em] text-fui-fg1">{flow.user_code}</code>
            <Link href={flow.verification_uri} target="_blank" rel="noopener noreferrer">{flow.verification_uri}</Link>
            <Spinner className="justify-self-start" label={t('upstreamVendors.copilot.editor.waiting')} labelPosition="after" size="tiny" />
          </>)}
        </>}
  </div>;
}
