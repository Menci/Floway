import { EyeOffRegular, EyeRegular, FolderOpenRegular } from '@fluentui/react-icons';
import { useRef, useState } from 'react';
import { Controller, useFormContext } from 'react-hook-form';

import { useTranslation } from './translation';
import type { VertexDashboardUpstreamRecord } from '@floway-dev/upstream-vertex-control-plane';
import type { UpstreamConfigSectionProps, UpstreamEditorValues } from '@floway-dev/upstream-web';
import { errorMessage } from '@floway-dev/web-lib';
import { Input, OutcomeMessageBar, SecretInput, Textarea, infoLabelSlot } from '@floway-dev/web-ui';
import { Button, Field } from '@floway-dev/web-winui';

type VertexFormValues = UpstreamEditorValues<VertexDashboardUpstreamRecord['config'], VertexDashboardUpstreamRecord['state']>;

function InlineCodeText({ children }: { children: string }) {
  return (
    <>
      {children.split(/`([^`]+)`/g).map((part, index) => (
        index % 2 === 1 ? <code key={index}>{part}</code> : part
      ))}
    </>
  );
}

function VertexConfigInner({ readOnly, record }: {
  readOnly: boolean;
  record: VertexDashboardUpstreamRecord;
}) {
  const { t } = useTranslation();
  const { control, getValues, setValue } = useFormContext<VertexFormValues>();
  const redacted = record.config.credentials === undefined && record.config.credentialsSet === true;
  const [visible, setVisible] = useState(() => !readOnly && !redacted && !getValues('config.credentials'));
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const loadFile = async (file: File) => {
    setError(null);
    try {
      const text = await file.text();
      setValue('config.credentials', text, { shouldDirty: true });
      setVisible(false);
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return <div className="grid gap-4">
    <Field label={{ children: infoLabelSlot(t('upstreamVendors.vertex.editor.projectId'), <InlineCodeText>{t('upstreamVendors.vertex.editor.projectIdHint')}</InlineCodeText>) }}>
      <Controller control={control} name="config.projectId" render={({ field }) => <Input className="font-mono" name={field.name} onBlur={field.onBlur} onChange={(_, data) => field.onChange(data.value)} placeholder="my-project" readOnly={readOnly} ref={field.ref} value={field.value} />} />
    </Field>
    <Field label={{ children: infoLabelSlot(t('upstreamVendors.vertex.editor.location'), <InlineCodeText>{t('upstreamVendors.vertex.editor.locationHint')}</InlineCodeText>) }}>
      <Controller control={control} name="config.location" render={({ field }) => <Input className="font-mono" name={field.name} onBlur={field.onBlur} onChange={(_, data) => field.onChange(data.value)} placeholder="global" readOnly={readOnly} ref={field.ref} value={field.value} />} />
    </Field>
    <Field label={{ children: infoLabelSlot(t('upstreamVendors.vertex.editor.credentials'), <InlineCodeText>{t('upstreamVendors.vertex.editor.credentialsHint')}</InlineCodeText>) }}>
      <Controller
        control={control}
        name="config.credentials"
        render={({ field }) => visible
          ? <Textarea className="font-mono" name={field.name} onBlur={field.onBlur} onChange={(_, data) => field.onChange(data.value)} placeholder='{ "type": "authorized_user", … }' readOnly={readOnly} ref={field.ref} rows={8} spellCheck={false} value={field.value ?? ''} />
          // Single-line password inputs strip newlines per HTML spec, so masked
          // display stays read-only with a placeholder mask while multi-line
          // JSON editing happens in the revealed Textarea.
          : <SecretInput
              className="font-mono"
              onBlur={field.onBlur}
              readOnly
              revealed={false}
              value={redacted || Boolean(field.value) ? '••••••••••••••••' : ''}
            />}
      />
    </Field>
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    {(!redacted || !readOnly) && <div className="flex flex-wrap items-center gap-2">
      {!redacted && <Button icon={visible ? <EyeOffRegular /> : <EyeRegular />} onClick={() => setVisible(value => !value)}>
        {visible ? t('upstreamVendors.vertex.editor.hideCredentials') : t('upstreamVendors.vertex.editor.showCredentials')}
      </Button>}
      {!readOnly && <>
        <Button icon={<FolderOpenRegular />} onClick={() => fileInput.current?.click()}>{t('upstreamVendors.vertex.editor.loadFile')}</Button>
        <input
          accept=".json,application/json"
          className="hidden"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void loadFile(file);
          }}
          ref={fileInput}
          type="file"
        />
      </>}
    </div>}
  </div>;
}

export function VertexConfig({ readOnly, record }: UpstreamConfigSectionProps<VertexDashboardUpstreamRecord>) {
  return <VertexConfigInner key={`${record.id}:${record.updated_at}`} readOnly={readOnly} record={record} />;
}
