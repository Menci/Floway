import type { FieldProps, InfoButtonProps } from '@fluentui/react-components';
import { ArrowClockwiseRegular } from '@fluentui/react-icons';
import { useState, type ReactNode } from 'react';
import { Controller, useFormContext, useWatch } from 'react-hook-form';

import { ReadyToSaveHint } from './components/ready-to-save-hint';
import type { upstreamWebEn } from './locales/en';
import type { UpstreamConfigSectionProps, UpstreamEditorValues, UpstreamWebRecordBase } from './types';
import { createTypedTranslation, type FlattenCatalog } from '@floway-dev/web-i18n';
import type { ApiResult } from '@floway-dev/web-lib';
import {
  infoLabelSlot, Input, OutcomeMessageBar, ResourceListActions, SECTION_STACK_CLASS, SectionHeader, useRefresh,
} from '@floway-dev/web-ui';
import type { uiEn } from '@floway-dev/web-ui/locales/en';
import { Button, Field, Spinner, Text } from '@floway-dev/web-winui';

type VendorTexts<Kind extends string, TLocale> = FlattenCatalog<{
  ui: typeof uiEn;
  upstreamWeb: typeof upstreamWebEn;
  upstreamVendors: Record<Kind, TLocale>;
}>;

export const createUpstreamTranslation = <Kind extends string, TLocale>(): ReturnType<
  typeof createTypedTranslation<VendorTexts<Kind, TLocale>>
> => createTypedTranslation<VendorTexts<Kind, TLocale>>();

const { useTranslation } = createUpstreamTranslation<never, never>();

export function InlineCodeText({ children }: { children: string }) {
  return <>{children.split(/`([^`]+)`/g).map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part))}</>;
}

export function ConfigTextField({ fieldClassName, info, inputClassName = 'font-mono', label, name, placeholder, readOnly, required }: {
  fieldClassName?: string | undefined;
  info?: InfoButtonProps['info'] | undefined;
  inputClassName?: string | undefined;
  label: FieldProps['label'];
  name: string;
  placeholder?: string | undefined;
  readOnly: boolean;
  required?: boolean | undefined;
}) {
  const { control } = useFormContext();
  const resolvedLabel = info !== undefined && typeof label === 'string' ? { children: infoLabelSlot(label, info) } : label;
  return <Field {...(fieldClassName !== undefined ? { className: fieldClassName } : {})} label={resolvedLabel}>
    <Controller control={control} name={name} render={({ field }) => (
      <Input
        className={inputClassName}
        name={field.name}
        onBlur={field.onBlur}
        onChange={(_, data) => field.onChange(data.value)}
        {...(placeholder !== undefined ? { placeholder } : {})}
        readOnly={readOnly}
        ref={field.ref}
        {...(required !== undefined ? { required } : {})}
        value={(field.value as string | null | undefined) ?? ''}
      />
    )} />
  </Field>;
}

export function UsageProbeSection<TRefreshed>({ children, emptyText, fetchProbe, hasData, header, loadLabel, onRefreshed, readOnly = false, refreshLabel, title, warnings }: {
  children?: ReactNode;
  emptyText: string;
  fetchProbe: (signal: AbortSignal) => Promise<ApiResult<TRefreshed>>;
  hasData: boolean;
  header?: ReactNode;
  loadLabel: string;
  onRefreshed: (data: TRefreshed) => void;
  readOnly?: boolean | undefined;
  refreshLabel: string;
  title: string;
  warnings?: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const { refresh: load, refreshing: loading } = useRefresh(async signal => {
    setError(null);
    const result = await fetchProbe(signal);
    if (signal.aborted) return;
    if (result.error) setError(result.error.message);
    else onRefreshed(result.data);
  });

  return <section className={SECTION_STACK_CLASS}>
    {header}
    <SectionHeader level={3} title={title} actions={!readOnly && (
      <ResourceListActions appearance="subtle" onRefresh={() => void load()} refreshLabel={hasData ? refreshLabel : loadLabel} refreshing={loading} />
    )} />
    {children}
    {!hasData && !loading && <Text size={200} className="text-fui-fg3">{emptyText}</Text>}
    {warnings}
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
  </section>;
}

type PatchResult = ApiResult<{ patch: { config?: unknown; state?: unknown } }>;

export function OAuthAccountSection<TRecord extends UpstreamWebRecordBase & { config: { accounts: unknown[] } }>({
  buildPreviewRecord, isPersisted, kind, onPatch, readOnly, record, refreshCredential, renderAccount, renderImport,
}: UpstreamConfigSectionProps<TRecord> & {
  kind: TRecord['kind'];
  refreshCredential: (previewRecord: Record<string, unknown>) => Promise<PatchResult>;
  renderAccount: (ctx: {
    liveRecord: TRecord;
    runPatchAction: (setBusy: (busy: boolean) => void, action: (previewRecord: Record<string, unknown>) => Promise<PatchResult>) => Promise<void>;
  }) => ReactNode;
  renderImport: (ctx: {
    close: () => void;
    hasAccount: boolean;
    liveRecord: TRecord;
    setError: (error: string | null) => void;
    values: UpstreamEditorValues;
  }) => ReactNode;
}) {
  const { t } = useTranslation();
  type Values = UpstreamEditorValues<TRecord['config'], TRecord['state']>;
  const values = useWatch<Values>() as Values;
  const liveRecord = { ...record, kind, config: values.config, state: values.state };
  const hasAccount = liveRecord.config.accounts.length > 0;
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState(!hasAccount);
  const [error, setError] = useState<string | null>(null);

  const runPatchAction = async (setBusy: (busy: boolean) => void, action: (previewRecord: Record<string, unknown>) => Promise<PatchResult>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action(buildPreviewRecord(values));
      if (result.error) setError(result.error.message);
      else onPatch(result.data.patch, isPersisted);
    } finally {
      setBusy(false);
    }
  };

  return <div className="grid gap-4">
    {hasAccount && renderAccount({ liveRecord, runPatchAction })}
    {hasAccount && !readOnly && !isPersisted && <ReadyToSaveHint kind={kind} />}
    {hasAccount && !readOnly && <div className="flex flex-wrap items-center gap-2">
      <Button appearance="primary" disabledFocusable={refreshing} icon={refreshing ? <Spinner size="tiny" /> : <ArrowClockwiseRegular />} onClick={() => void runPatchAction(setRefreshing, refreshCredential)}>
        {t('upstreamWeb.editor.oauth.refresh')}
      </Button>
      <Button onClick={() => setOpen(value => !value)}>{open ? t('ui.cancel') : t('upstreamWeb.editor.oauth.reimport')}</Button>
    </div>}
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    {open && !readOnly && renderImport({ close: () => setOpen(false), hasAccount, liveRecord, setError, values })}
  </div>;
}
