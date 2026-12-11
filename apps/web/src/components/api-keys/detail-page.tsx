import {
  ArrowShuffle24Regular,
  Database24Regular,
  Delete24Regular,
  History24Regular,
  Key24Regular,
  KeyReset24Regular,
  Open16Regular,
  TextEditStyle24Regular,
} from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { useBlocker, useLocation, useNavigate, type BlockerFunction } from 'react-router';
import { z } from 'zod';

import type { AgentSetupLease } from './agent-setup';
import { AgentSetupCard } from './agent-setup-card';
import { KeyIcon } from './key-icons';
import { RetentionField, parsedRetention, type RetentionValue } from './retention-field';
import { RotateKeyDialog } from './rotate-dialog';
import { keySourceFields, keyWriteBody, refineKeySource, type KeySource } from './source';
import { useApiKeysVariants } from './variants';
import { api, callApi } from '../../api/client';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../../api/types';
import { fluentComponents } from '../../fluent';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { canonicalJson } from '../../lib/canonical-json';
import { drillOutNavigation, pageNavigation, useEntryRewrite } from '../../lib/page-navigation';
import { reachableModels } from '../models/reachability';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { ConfirmFlyoutPopover } from '../ui/confirm-flyout';
import { useDangerActionClasses } from '../ui/danger';
import { Dropdown, Input } from '../ui/fluent-form-controls';
import { SETTINGS_PAGE_CLASS, SETTINGS_SECTION_HEADER_CLASS } from '../ui/layout';
import { OutcomeMessageBar } from '../ui/outcome-message-bar';
import { useOutcomeToasts } from '../ui/outcome-toast';
import { Panel } from '../ui/panel';
import { SectionHeader } from '../ui/section-header';
import { SettingsCard, SettingsExpander, SettingsSwitch } from '../ui/settings-card';
import { useCopyToClipboard } from '../ui/use-copy-to-clipboard';
import { useDialogInvocation } from '../ui/use-dialog-invocation';
import { UpstreamAccessControl } from '../upstreams/access-control';

const { Button, Field, Option } = fluentComponents;

interface KeyFormValues {
  enabled: boolean;
  name: string;
  keySource: KeySource;
  customKey: string;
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

export function ApiKeyDetailPage({
  initialKey,
  initialSetupError,
  initialSetupLease,
  models,
  onBreadcrumbTitle,
  onCreatedInPlace,
  upstreams,
}: {
  initialKey: ApiKey | null;
  initialSetupError: string | null;
  initialSetupLease: AgentSetupLease | null;
  models: ControlPlaneModel[];
  onBreadcrumbTitle?: ((title: string | null, pathname?: string) => void) | undefined;
  onCreatedInPlace?: ((id: string) => void) | undefined;
  upstreams: UpstreamOption[];
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const rewrite = useEntryRewrite();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const dangerClasses = useDangerActionClasses();
  const { editActionsStyle, editGrouping } = useApiKeysVariants();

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
  // Set before navigating away after Save & Return or Delete so the unsaved
  // navigation blocker never prompts on a committed exit.
  const bypassBlockerRef = useRef(false);

  const schema = useMemo(
    () =>
      z
        .object({
          enabled: z.boolean(),
          name: z.string().trim().min(1, 'apiKeys.validation.nameRequired'),
          ...keySourceFields,
          upstreamOverride: z.boolean(),
          upstreamIds: z.array(z.string()),
          randomizeUpstreams: z.boolean(),
          dumpRetention: z.union([z.number(), z.null(), z.literal('invalid')]),
          openaiResponsesRetention: z.union([z.number(), z.literal('invalid')]),
        })
        .superRefine((value, ctx) => {
          if (isCreate) refineKeySource(value, ctx);
          for (const field of ['dumpRetention', 'openaiResponsesRetention'] as const) {
            if (value[field] === 'invalid') {
              ctx.addIssue({
                code: 'custom',
                message: 'apiKeys.retention.invalid',
                path: [field],
              });
            }
          }
        }),
    [isCreate],
  );

  const {
    control,
    handleSubmit,
    reset,
    setValue,
    formState: { errors },
  } = useForm<KeyFormValues>({
    resolver: zodResolver(schema),
    defaultValues: keyFormDefaults(initialKey),
  });
  const values = useWatch({ control }) as KeyFormValues;
  const hasUnsavedChanges = canonicalJson(values) !== baseline;

  // Re-arm the navigation blocker once an intentional in-place URL rewrite lands.
  useEffect(() => {
    bypassBlockerRef.current = false;
  }, [location.pathname]);

  // Report the active key's title up to the shared BreadcrumbBar header.
  useEffect(() => {
    onBreadcrumbTitle?.(savedKey ? savedKey.name : t('apiKeys.detail.documentTitleNew'));
  }, [onBreadcrumbTitle, savedKey, t]);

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
            json: { ...common, ...keyWriteBody(submitted.keySource, submitted.customKey) },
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
      const nextKey = result.data;
      const nextValues = keyFormDefaults(nextKey);
      const wasCreate = savedKey === null;
      setSavedKey(nextKey);
      reset(nextValues);
      setBaseline(canonicalJson(nextValues));
      handle.succeed(t(`apiKeys.toast.${mutationKind}.success`, { name: nextKey.name }));
      if (returnAfterSave) {
        onBreadcrumbTitle?.(nextKey.name);
        bypassBlockerRef.current = true;
        void navigate('/dashboard/services/api-keys', drillOutNavigation);
      } else if (wasCreate) {
        const nextPath = `/dashboard/services/api-keys/${encodeURIComponent(nextKey.id)}`;
        onBreadcrumbTitle?.(nextKey.name, nextPath);
        onCreatedInPlace?.(nextKey.id);
        bypassBlockerRef.current = true;
        void navigate(nextPath, rewrite);
      } else {
        onBreadcrumbTitle?.(nextKey.name);
      }
    } finally {
      setSaving(false);
    }
  };

  const submitForm = (returnAfterSave: boolean) => {
    void handleSubmit(submitted => persist(submitted, returnAfterSave))();
  };

  const handleCancel = () => {
    void navigate('/dashboard/services/api-keys', drillOutNavigation);
  };

  const handleDelete = async (): Promise<string | null> => {
    if (!savedKey) return null;
    const handle = toasts.start(t('apiKeys.toast.delete.pending', { name: savedKey.name }));
    const result = await callApi(() => api.api.keys[':id'].$delete({ param: { id: savedKey.id } }));
    if (result.error) {
      handle.settle();
      return result.error.message;
    }
    handle.succeed(t('apiKeys.toast.delete.success', { name: savedKey.name }));
    bypassBlockerRef.current = true;
    void navigate('/dashboard/services/api-keys', drillOutNavigation);
    return null;
  };

  const keySourceLabels: Record<KeySource, string> = {
    generate: t('apiKeys.source.generate'),
    custom: t('apiKeys.source.custom'),
  };

  return <div className="grid min-w-0">
    <form
      className={SETTINGS_PAGE_CLASS}
      onSubmit={event => {
        event.preventDefault();
        submitForm(false);
      }}
    >
      {editGrouping === 'grouped' && (
        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader level={4} title={t('apiKeys.detail.sectionSettings')} />
        </div>
      )}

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

      {isCreate && (
        <SettingsExpander
          action={<Dropdown
            aria-label={t('apiKeys.form.keySource')}
            disabled={saving}
            onOptionSelect={(_, data) => {
              if (data.optionValue !== 'generate' && data.optionValue !== 'custom') return;
              setValue('keySource', data.optionValue, { shouldValidate: true });
            }}
            selectedOptions={[values.keySource]}
            value={keySourceLabels[values.keySource]}
          >
            <Option value="generate">{keySourceLabels.generate}</Option>
            <Option value="custom">{keySourceLabels.custom}</Option>
          </Dropdown>}
          description={t('apiKeys.form.keySourceHint')}
          disclosureDisabled={values.keySource !== 'custom'}
          header={t('apiKeys.form.keySource')}
          icon={<Key24Regular />}
          revealOn={Boolean(errors.customKey)}
          toggledOn={values.keySource === 'custom'}
        >
          <Field
            label={t('apiKeys.form.customKey')}
            validationMessage={errors.customKey?.message ? t(errors.customKey.message) : undefined}
            validationState={errors.customKey ? 'error' : 'none'}
          >
            <Input
              disabled={saving || values.keySource !== 'custom'}
              onChange={(_, data) => setValue('customKey', data.value, { shouldValidate: true })}
              placeholder={t('apiKeys.form.customKeyPlaceholder')}
              value={values.customKey}
            />
          </Field>
        </SettingsExpander>
      )}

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
          {editGrouping === 'grouped' && (
            <div className={SETTINGS_SECTION_HEADER_CLASS}>
              <SectionHeader level={4} title={t('apiKeys.detail.sectionActions')} />
            </div>
          )}

          <SettingsCard
            description={t('apiKeys.detail.rotateDescription')}
            header={t('apiKeys.actions.rotate')}
            icon={<KeyReset24Regular />}
            onClick={() => rotateDialog.open(savedKey)}
          />

          {showCapturedRequestsCard && (
            <SettingsCard
              actionIcon={editActionsStyle === 'semantic-button' ? <Open16Regular /> : undefined}
              description={t('apiKeys.detail.viewCapturedRequestsDescription')}
              header={t('apiKeys.actions.viewCapturedRequests')}
              icon={<History24Regular />}
              navigationOptions={pageNavigation}
              to={capturedRequestsPath(savedKey.id)}
            />
          )}

          {editActionsStyle === 'semantic-button'
            ? <SettingsCard
                action={<ConfirmFlyoutPopover
                  actionLabel={t('apiKeys.actions.delete')}
                  disabled={saving}
                  message={t('apiKeys.delete.message', { name: savedKey.name })}
                  onConfirm={handleDelete}
                  onOpenChange={setDeleteOpen}
                  open={deleteOpen}
                  title={t('apiKeys.delete.title')}
                >
                  <Button
                    className={dangerClasses.button}
                    disabled={saving}
                    onClick={() => setDeleteOpen(true)}
                  >
                    {t('apiKeys.actions.delete')}
                  </Button>
                </ConfirmFlyoutPopover>}
                description={t('apiKeys.detail.deleteDescription')}
                header={t('apiKeys.actions.delete')}
                icon={<Delete24Regular />}
              />
            : <div ref={setDeleteAnchor}>
                <SettingsCard
                  danger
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
              </div>}
        </div>

        <div className={editGrouping === 'grouped' ? 'mt-[30px] min-w-0' : 'mt-7 min-w-0'}>
          <Panel className="min-w-0">
            <AgentSetupCard
              clipboard={clipboard}
              initialApiKeyId={initialSetupLease ? initialKey?.id ?? null : null}
              initialError={initialSetupError}
              initialLease={initialSetupLease}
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
            onSaved={rotated => { setSavedKey(rotated); }}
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
  keySource: 'generate',
  customKey: '',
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
