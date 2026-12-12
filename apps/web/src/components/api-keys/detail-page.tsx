import {
  ArrowShuffle24Regular,
  Database24Regular,
  Delete24Regular,
  History24Regular,
  KeyReset24Regular,
  TextEditStyle24Regular,
} from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { useBlocker, useLocation, useNavigate, type BlockerFunction } from 'react-router';
import { z } from 'zod';

import { AgentSetupCard } from './agent-setup-card';
import { reloadApiKeys, useApiKeysDataStore } from './data-store';
import { KeyIcon } from './key-icons';
import { RotateKeyDialog } from './rotate-dialog';
import { api, callApi } from '../../api/client';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../../api/types';
import { fluentComponents } from '../../fluent';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { canonicalJson } from '../../lib/canonical-json';
import { pageNavigation, slideBackNavigation, useEntryRewrite } from '../../lib/page-navigation';
import { reachableModels } from '../models/reachability';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { ConfirmFlyoutPopover } from '../ui/confirm-flyout';
import { DashboardPageHeader } from '../ui/dashboard-page-header';
import { Input } from '../ui/fluent-form-controls';
import { SETTINGS_PAGE_CLASS, SETTINGS_SECTION_HEADER_CLASS } from '../ui/layout';
import { OutcomeMessageBar } from '../ui/outcome-message-bar';
import { useOutcomeToasts } from '../ui/outcome-toast';
import { Panel } from '../ui/panel';
import { RetentionField, parsedRetention, type RetentionValue } from '../ui/retention-field';
import { SearchableMenuFlyout } from '../ui/searchable-menu-flyout';
import { SectionHeader } from '../ui/section-header';
import { SettingsCard, SettingsSwitch } from '../ui/settings-card';
import { useCopyToClipboard } from '../ui/use-copy-to-clipboard';
import { useDialogInvocation } from '../ui/use-dialog-invocation';
import { UpstreamAccessControl } from '../upstreams/access-control';

const { Button, Field } = fluentComponents;

interface KeyFormValues {
  enabled: boolean;
  name: string;
  upstreamOverride: boolean;
  upstreamIds: string[];
  randomizeUpstreams: boolean;
  dumpRetention: RetentionValue;
  openaiResponsesRetention: Exclude<RetentionValue, null>;
}

const OPENAI_RESPONSES_RETENTION_MAX_SECONDS = 10 * 365 * 86400;

const DUMP_RETENTION_PRESETS = [
  { seconds: 3600 },
  { seconds: 6 * 3600 },
  { seconds: 24 * 3600 },
  { seconds: 7 * 86400 },
] as const;

const OPENAI_RESPONSES_RETENTION_PRESETS = [
  { seconds: 7 * 86400 },
  { seconds: 30 * 86400 },
] as const;

const capturedRequestsPath = (keyId: string) => `/dashboard/monitor/requests?key=${encodeURIComponent(keyId)}`;

const keyFormSchema = z
  .object({
    enabled: z.boolean(),
    name: z.string().trim().min(1, 'apiKeys.validation.nameRequired'),
    upstreamOverride: z.boolean(),
    upstreamIds: z.array(z.string()),
    randomizeUpstreams: z.boolean(),
    dumpRetention: z.union([z.number(), z.null(), z.literal('invalid')]),
    openaiResponsesRetention: z.union([z.number(), z.literal('invalid')]),
  })
  .superRefine((value, ctx) => {
    for (const field of ['dumpRetention', 'openaiResponsesRetention'] as const) {
      if (value[field] === 'invalid') {
        ctx.addIssue({
          code: 'custom',
          message: 'common.retention.invalid',
          path: [field],
        });
      }
    }
  });

export function ApiKeyDetailPage({
  initialKey,
  models,
  onCreatedKey,
  upstreams,
}: {
  initialKey: ApiKey | null;
  models: ControlPlaneModel[];
  onCreatedKey?: ((id: string) => void) | undefined;
  upstreams: UpstreamOption[];
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const rewrite = useEntryRewrite();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const storedKeys = useApiKeysDataStore(state => state.keys);
  const pickerQuery = useApiKeysDataStore(state => state.pickerQuery);
  const pickerScrollTop = useApiKeysDataStore(state => state.pickerScrollTop);
  const pickerHasScroll = useApiKeysDataStore(state => state.pickerHasScroll);
  const setPickerQuery = useApiKeysDataStore(state => state.setPickerQuery);
  const setPickerScrollTop = useApiKeysDataStore(state => state.setPickerScrollTop);

  const [savedKey, setSavedKey] = useState<ApiKey | null>(initialKey);
  const isCreate = savedKey === null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteAnchor, setDeleteAnchor] = useState<HTMLElement | null>(null);
  const rotateDialog = useDialogInvocation<ApiKey>();

  // Holds the canonical JSON of the last persisted (or initial) form snapshot
  // so dirtiness stays accurate even when fields write through setValue.
  const [baseline, setBaseline] = useState(() => canonicalJson(keyFormDefaults(initialKey)));
  // Set before navigating away after Save & Return, in-place Create, or Delete
  // so the unsaved navigation blocker never prompts on a committed exit.
  const bypassBlockerRef = useRef(false);

  const {
    control,
    handleSubmit,
    reset,
    setValue,
    formState: { errors },
  } = useForm<KeyFormValues>({
    resolver: zodResolver(keyFormSchema),
    defaultValues: keyFormDefaults(initialKey),
  });
  const values = useWatch({ control }) as KeyFormValues;
  const hasUnsavedChanges = canonicalJson(values) !== baseline;

  // Re-arm the navigation blocker once an intentional in-place URL rewrite lands.
  useEffect(() => {
    bypassBlockerRef.current = false;
  }, [location.pathname]);

  const blocker = useBlocker(useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) =>
      !bypassBlockerRef.current
      && currentLocation.pathname !== nextLocation.pathname
      && hasUnsavedChanges,
    [hasUnsavedChanges],
  ));

  const leaveDialog = useDialogInvocation<void>();
  const blocked = blocker.state === 'blocked';
  const [dialogFollowsBlocked, setDialogFollowsBlocked] = useState(blocked);
  if (dialogFollowsBlocked !== blocked) {
    setDialogFollowsBlocked(blocked);
    if (blocked) leaveDialog.open(); else leaveDialog.close();
  }

  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedChanges) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasUnsavedChanges]);

  const retentionWarning = retentionWarningText(
    savedKey?.dump_retention_seconds ?? null,
    values.dumpRetention,
    'apiKeys.retention.warning',
    t,
  );
  const openaiResponsesRetentionWarning = retentionWarningText(
    savedKey?.responses_retention_seconds ?? null,
    values.openaiResponsesRetention,
    'apiKeys.retention.openaiResponsesWarning',
    t,
  );

  // Show the captured-requests card only when dump retention is active (not off)
  // AND the retention setting matches what is currently saved on the server.
  const showCapturedRequestsCard = savedKey !== null
    && savedKey.dump_retention_seconds !== null
    && values.dumpRetention === savedKey.dump_retention_seconds;

  const agentSetupModels = useMemo(
    () => (savedKey ? reachableModels(models, savedKey.upstream_ids) : []),
    [models, savedKey],
  );

  const switcherItems = useMemo(() => {
    const source = storedKeys ?? (savedKey ? [savedKey] : []);
    return source.map(item => ({
      id: item.id,
      label: item.name,
      icon: <KeyIcon
        className={item.enabled ? undefined : 'text-[var(--winui-text-fill-secondary)]'}
        enabled={item.enabled}
        size={16}
      />,
    }));
  }, [savedKey, storedKeys]);

  const handleSwitchKey = (item: { id: string }) => {
    if (savedKey !== null && item.id === savedKey.id) return;
    void navigate(`/dashboard/services/api-keys/${encodeURIComponent(item.id)}`, pageNavigation);
  };

  const persist = async (submitted: KeyFormValues, returnAfterSave: boolean) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const common = {
        name: submitted.name.trim(),
        enabled: submitted.enabled,
        upstream_ids: submitted.upstreamOverride ? submitted.upstreamIds : null,
        randomize_upstreams: submitted.randomizeUpstreams,
        dump_retention_seconds: parsedRetention(submitted.dumpRetention),
        responses_retention_seconds: parsedRetention(submitted.openaiResponsesRetention),
      };
      const mutationKind = savedKey === null ? 'create' : 'edit';
      const handle = toasts.start(t(`apiKeys.toast.${mutationKind}.pending`, { name: common.name }));
      const result = savedKey === null
        ? await callApi(() => api.api.keys.$post({
            json: { ...common, key_source: 'generate' },
          }))
        : await callApi(() => api.api.keys[':id'].$patch({
            param: { id: savedKey.id },
            json: common,
          }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      const refreshed = await reloadApiKeys();
      if (refreshed.error !== null) {
        useApiKeysDataStore.getState().upsertKeyLocal(result.data);
        if (returnAfterSave) useApiKeysDataStore.getState().setError(refreshed.error);
        else setError(refreshed.error);
      }
      const nextKey = refreshed.data?.find(item => item.id === result.data.id) ?? result.data;
      const nextValues = keyFormDefaults(nextKey);
      const wasCreate = savedKey === null;
      setSavedKey(nextKey);
      reset(nextValues);
      setBaseline(canonicalJson(nextValues));
      handle.succeed(t(`apiKeys.toast.${mutationKind}.success`, { name: nextKey.name }));
      if (returnAfterSave) {
        bypassBlockerRef.current = true;
        void navigate('/dashboard/services/api-keys', slideBackNavigation);
      } else if (wasCreate) {
        const nextPath = `/dashboard/services/api-keys/${encodeURIComponent(nextKey.id)}`;
        onCreatedKey?.(nextKey.id);
        bypassBlockerRef.current = true;
        void navigate(nextPath, rewrite);
      }
    } finally {
      setSaving(false);
    }
  };

  const submitForm = (returnAfterSave: boolean) => {
    void handleSubmit(submitted => persist(submitted, returnAfterSave))();
  };

  const handleCancel = () => {
    void navigate('/dashboard/services/api-keys', slideBackNavigation);
  };

  const handleDelete = async (): Promise<string | null> => {
    if (!savedKey) return null;
    const handle = toasts.start(t('apiKeys.toast.delete.pending', { name: savedKey.name }));
    const result = await callApi(() => api.api.keys[':id'].$delete({ param: { id: savedKey.id } }));
    if (result.error) {
      handle.settle();
      return result.error.message;
    }
    const refreshed = await reloadApiKeys();
    if (refreshed.error !== null) {
      useApiKeysDataStore.getState().removeKeyLocal(savedKey.id);
      useApiKeysDataStore.getState().setError(refreshed.error);
    }
    handle.succeed(t('apiKeys.toast.delete.success', { name: savedKey.name }));
    bypassBlockerRef.current = true;
    void navigate('/dashboard/services/api-keys', slideBackNavigation);
    return null;
  };

  return <div className="grid min-w-0">
    <DashboardPageHeader
      breadcrumbAriaLabel={t('apiKeys.breadcrumbLabel')}
      segments={[
        { label: t('apiKeys.title'), to: '/dashboard/services/api-keys' },
        savedKey
          ? {
              label: savedKey.name,
              renderCurrent: () => (
                <SearchableMenuFlyout
                  clearAriaLabel={t('apiKeys.switcher.clearFilter')}
                  emptyLabel={t('apiKeys.switcher.empty')}
                  hasSavedScroll={pickerHasScroll}
                  items={switcherItems}
                  listAriaLabel={t('apiKeys.list.ariaLabel')}
                  onQueryChange={setPickerQuery}
                  onScrollTopChange={setPickerScrollTop}
                  onSelect={handleSwitchKey}
                  placeholder={t('apiKeys.switcher.placeholder')}
                  query={pickerQuery}
                  scrollTop={pickerScrollTop}
                  searchAriaLabel={t('apiKeys.switcher.placeholder')}
                  selectedId={savedKey.id}
                  triggerAriaLabel={t('apiKeys.switcher.triggerAriaLabel', { name: savedKey.name })}
                  triggerLabel={savedKey.name}
                />
              ),
            }
          : { label: t('apiKeys.detail.documentTitleNew') },
      ]}
    />

    <form
      className={SETTINGS_PAGE_CLASS}
      onSubmit={event => {
        event.preventDefault();
        submitForm(false);
      }}
    >
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={t('apiKeys.detail.sectionSettings')} />
      </div>

      <SettingsCard
        action={<SettingsSwitch
          checked={values.enabled}
          disabled={saving}
          label={t('apiKeys.form.enabled')}
          onChange={checked => setValue('enabled', checked)}
        />}
        description={t('apiKeys.form.enabledHint')}
        header={t('apiKeys.form.enabled')}
        icon={<KeyIcon enabled={values.enabled} />}
      />

      <SettingsCard
        action={<div className="w-[240px] max-w-full">
          <Controller
            control={control}
            name="name"
            render={({ field }) => (
              <Field
                validationMessage={errors.name?.message ? t(errors.name.message) : undefined}
                validationState={errors.name ? 'error' : 'none'}
              >
                <Input
                  {...field}
                  aria-label={t('apiKeys.form.name')}
                  disabled={saving}
                  placeholder={t('apiKeys.form.namePlaceholder')}
                />
              </Field>
            )}
          />
        </div>}
        description={t('apiKeys.form.nameHint')}
        header={t('apiKeys.form.name')}
        icon={<TextEditStyle24Regular />}
      />

      <UpstreamAccessControl
        available={upstreams}
        disabled={saving}
        ids={values.upstreamIds}
        override={values.upstreamOverride}
        onChange={next => {
          setValue('upstreamOverride', next.override);
          setValue('upstreamIds', next.ids);
        }}
      />

      <SettingsCard
        action={<SettingsSwitch
          checked={values.randomizeUpstreams}
          disabled={saving}
          label={t('apiKeys.form.randomizeUpstreams')}
          onChange={checked => setValue('randomizeUpstreams', checked)}
        />}
        description={t('apiKeys.form.randomizeUpstreamsHint')}
        header={t('apiKeys.form.randomizeUpstreams')}
        icon={<ArrowShuffle24Regular />}
      />

      <Controller
        control={control}
        name="dumpRetention"
        render={({ field }) => (
          <>
            <RetentionField
              description={t('apiKeys.form.retentionHint')}
              disabled={saving}
              icon={<History24Regular />}
              label={t('apiKeys.form.retention')}
              offLabel={t('apiKeys.retention.offCapture')}
              offValue={null}
              presets={DUMP_RETENTION_PRESETS}
              value={field.value}
              onChange={field.onChange}
            />
            {retentionWarning !== null && (
              <OutcomeMessageBar intent="warning">{retentionWarning}</OutcomeMessageBar>
            )}
          </>
        )}
      />

      <Controller
        control={control}
        name="openaiResponsesRetention"
        render={({ field }) => (
          <>
            <RetentionField
              defaultUnit="d"
              description={t('apiKeys.form.openaiResponsesRetentionHint')}
              disabled={saving}
              icon={<Database24Regular />}
              label={t('apiKeys.form.openaiResponsesRetention')}
              maximumSeconds={OPENAI_RESPONSES_RETENTION_MAX_SECONDS}
              minimumSeconds={86400}
              multipleOfSeconds={86400}
              offLabel={t('apiKeys.retention.offPersist')}
              offValue={0}
              presets={OPENAI_RESPONSES_RETENTION_PRESETS}
              value={field.value}
              onChange={field.onChange}
            />
            {openaiResponsesRetentionWarning !== null && (
              <OutcomeMessageBar intent="warning">{openaiResponsesRetentionWarning}</OutcomeMessageBar>
            )}
          </>
        )}
      />

      {error && (
        <div className="mt-2">
          <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-start gap-2 mt-3">
        <Button disabled={saving} onClick={handleCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          appearance="secondary"
          disabled={!isCreate && !hasUnsavedChanges}
          disabledFocusable={saving}
          type="submit"
        >
          {isCreate ? t('apiKeys.actions.create') : t('apiKeys.actions.save')}
        </Button>
        <Button
          appearance="primary"
          disabled={!isCreate && !hasUnsavedChanges}
          disabledFocusable={saving}
          onClick={() => submitForm(true)}
        >
          {isCreate ? t('apiKeys.actions.createAndReturn') : t('apiKeys.actions.saveAndReturn')}
        </Button>
      </div>
    </form>

    {savedKey !== null && (
      <>
        <div className={`${SETTINGS_PAGE_CLASS} mt-[30px]`}>
          <div className={SETTINGS_SECTION_HEADER_CLASS}>
            <SectionHeader level={4} title={t('apiKeys.detail.sectionActions')} />
          </div>

          <SettingsCard
            description={t('apiKeys.detail.rotateDescription')}
            header={t('apiKeys.actions.rotate')}
            icon={<KeyReset24Regular />}
            onClick={() => rotateDialog.open(savedKey)}
          />

          {showCapturedRequestsCard && (
            <SettingsCard
              description={t('apiKeys.detail.viewCapturedRequestsDescription')}
              header={t('apiKeys.actions.viewCapturedRequests')}
              icon={<History24Regular />}
              navigationOptions={pageNavigation}
              to={capturedRequestsPath(savedKey.id)}
            />
          )}

          <div ref={setDeleteAnchor}>
            <SettingsCard
              description={t('apiKeys.detail.deleteDescription')}
              header={t('apiKeys.actions.delete')}
              icon={<Delete24Regular />}
              onClick={() => setDeleteOpen(true)}
            />
            <ConfirmFlyoutPopover
              actionLabel={t('apiKeys.actions.delete')}
              disabled={saving}
              message={t('apiKeys.delete.message', { name: savedKey.name })}
              onConfirm={handleDelete}
              onOpenChange={setDeleteOpen}
              open={deleteOpen}
              positioning={{ target: deleteAnchor, position: 'below', align: 'end' }}
              title={t('apiKeys.delete.title')}
            />
          </div>
        </div>

        <div className="mt-[30px] min-w-0">
          <Panel className="min-w-0">
            <AgentSetupCard
              clipboard={clipboard}
              models={agentSetupModels}
              selectedKey={savedKey}
            />
          </Panel>
        </div>

        {rotateDialog.invocation && (
          <RotateKeyDialog
            apiKey={rotateDialog.invocation.value}
            key={rotateDialog.invocation.key}
            onOpenChange={open => { if (!open) rotateDialog.close(); }}
            onSaved={async rotated => {
              const refreshed = await reloadApiKeys();
              if (refreshed.error !== null) {
                useApiKeysDataStore.getState().upsertKeyLocal(rotated);
                setError(refreshed.error);
              }
              setSavedKey(refreshed.data?.find(item => item.id === rotated.id) ?? rotated);
            }}
            open={rotateDialog.isOpen}
          />
        )}
      </>
    )}

    {leaveDialog.invocation && <ConfirmDialog
      actionLabel={t('apiKeys.detail.leave.leave')}
      cancelLabel={t('apiKeys.detail.leave.stay')}
      key={leaveDialog.invocation.key}
      message={t('apiKeys.detail.leave.message')}
      onCancel={() => blocker.state === 'blocked' && blocker.reset()}
      onConfirm={() => leaveDialog.close()}
      onExited={() => { if (blocker.state === 'blocked') blocker.proceed(); }}
      onOpenChange={open => { if (!open && blocker.state === 'blocked') blocker.reset(); }}
      open={leaveDialog.isOpen}
      title={t('apiKeys.detail.leave.title')}
    />}
  </div>;
}

const keyFormDefaults = (apiKey: ApiKey | null): KeyFormValues => ({
  enabled: apiKey?.enabled ?? true,
  name: apiKey?.name ?? '',
  upstreamOverride: apiKey?.upstream_ids !== null && apiKey?.upstream_ids !== undefined,
  upstreamIds: apiKey?.upstream_ids ?? [],
  randomizeUpstreams: apiKey?.randomize_upstreams ?? false,
  dumpRetention: apiKey?.dump_retention_seconds ?? null,
  openaiResponsesRetention: apiKey?.responses_retention_seconds ?? 0,
});

// `null` and `0` are the same statement in different fields -- keep nothing --
// so both read as the retention being off.
const retentionWarningText = (
  previous: number | null,
  next: number | null | 'invalid',
  prefix: 'apiKeys.retention.warning' | 'apiKeys.retention.openaiResponsesWarning',
  t: TFunction,
) => {
  if (previous === null || previous === 0 || next === 'invalid') return null;
  if (next === null || next === 0) return t(`${prefix}Disable`);
  if (next < previous) return t(`${prefix}Shrink`);
  return null;
};
