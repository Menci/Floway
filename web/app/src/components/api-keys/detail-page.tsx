import {
  Delete24Regular,
  History24Regular,
  KeyReset24Regular,
  TextEditStyle24Regular,
} from '@fluentui/react-icons';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useBlocker, useLocation, useNavigate, type BlockerFunction } from 'react-router';

import { api, callApi } from '../../api/client';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../../api/types';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { ClientSettingsCards, type ModelCatalogPreview } from '../client-settings/cards';
import {
  hasInvalidClientSettingsDraft,
  toClientSettingsOverrides,
  type ClientSettingsDraft,
} from '../client-settings/draft';
import { ClientSettingsSectionHeader } from '../client-settings/section-header';
import { reachableModels } from '../models/reachability';
import { UpstreamAccessControl } from '../upstreams/access-control';
import { AgentSetupCard } from './agent-setup-card';
import { deleteApiKeyAndSync, syncApiKeysAfterMutation, useApiKeysDataStore } from './data-store';
import { KeyIcon } from './key-icons';
import { sortApiKeysByName, type KeySource, type ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import { canonicalJson, pageNavigation, slideBackNavigation, useEntryRewrite } from '@floway-dev/web-lib';
import {
  ChoiceGroup,
  ConfirmDialog,
  ConfirmFlyoutPopover,
  DialogShell,
  Input,
  OutcomeMessageBar,
  PageHeader,
  Panel,
  RetentionField,
  SETTINGS_COLUMN_MAX_WIDTH_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_SECTION_HEADER_CLASS,
  SearchableMenuFlyout,
  SectionHeader,
  SettingsCard,
  SettingsSwitch,
  parsedRetention,
  useCopyToClipboard,
  useDangerTextClass,
  useDialogInvocation,
  useDiscardGuard,
  useOutcomeToasts,
  type RetentionValue,
} from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Field, Text } from '@floway-dev/web-winui';

interface KeyDraft {
  enabled: boolean;
  name: string;
  upstreamOverride: boolean;
  upstreamIds: string[];
  dumpRetention: RetentionValue;
  clientSettings: ClientSettingsDraft;
}

const DUMP_RETENTION_PRESETS = [
  { seconds: 3600 },
  { seconds: 6 * 3600 },
  { seconds: 24 * 3600 },
  { seconds: 7 * 86400 },
] as const;

const draftFromKey = (apiKey: ApiKey | null): KeyDraft => ({
  enabled: apiKey?.enabled ?? true,
  name: apiKey?.name ?? '',
  upstreamOverride: apiKey?.upstream_ids !== null && apiKey?.upstream_ids !== undefined,
  upstreamIds: apiKey?.upstream_ids ?? [],
  dumpRetention: apiKey?.dump_retention_seconds ?? null,
  clientSettings: apiKey?.client_settings ?? {},
});

const comparableDraft = (draft: KeyDraft) => canonicalJson({
  ...draft,
  clientSettings: hasInvalidClientSettingsDraft(draft.clientSettings)
    ? draft.clientSettings
    : toClientSettingsOverrides(draft.clientSettings),
});

export function ApiKeyDetailPage({
  initialKey,
  models,
  onCreatedKey,
  parentClientSettings,
  upstreams,
}: {
  initialKey: ApiKey | null;
  models: ControlPlaneModel[];
  onCreatedKey?: ((id: string) => void) | undefined;
  parentClientSettings: ResolvedClientSettings;
  upstreams: UpstreamOption[];
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const rewrite = useEntryRewrite();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const {
    keys: storedKeys,
    pickerQuery,
    pickerScrollTop,
    pickerHasScroll,
    setPickerQuery,
    setPickerScrollTop,
  } = useApiKeysDataStore();

  const [savedKey, setSavedKey] = useState<ApiKey | null>(initialKey);
  const isCreate = savedKey === null;
  const [draft, setDraft] = useState<KeyDraft>(() => draftFromKey(initialKey));
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteAnchor, setDeleteAnchor] = useState<HTMLElement | null>(null);
  const rotateDialog = useDialogInvocation<ApiKey>();
  // Set before navigating away after Save & Return, in-place Create, or Delete
  // so the unsaved navigation blocker never prompts on a committed exit.
  const bypassBlockerRef = useRef(false);

  const patchDraft = (patch: Partial<KeyDraft>) => setDraft(current => ({ ...current, ...patch }));
  const trimmedName = draft.name.trim();
  const nameError = submitted && !trimmedName ? t('apiKeys.validation.nameRequired') : undefined;
  const scopedModelsPreview = useMemo<ModelCatalogPreview>(() => ({
    status: 'ready',
    models: reachableModels(
      models,
      draft.upstreamOverride ? draft.upstreamIds : null,
    ),
  }), [models, draft.upstreamOverride, draft.upstreamIds]);
  const hasInvalidClientSettings = hasInvalidClientSettingsDraft(draft.clientSettings);
  const hasUnsavedChanges = comparableDraft(draft) !== comparableDraft(draftFromKey(savedKey));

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
    if (!hasUnsavedChanges) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasUnsavedChanges]);

  const retentionWarning = retentionWarningText(
    savedKey?.dump_retention_seconds ?? null,
    draft.dumpRetention,
    t,
  );
  const savedEffectiveOpenAIResponsesRetentionSeconds = savedKey === null
    ? null
    : (savedKey.client_settings.openaiResponsesRetentionSeconds ?? parentClientSettings.openaiResponsesRetentionSeconds.value);

  // Show the captured-requests card only when dump retention is active (not off)
  // AND the retention setting matches what is currently saved on the server.
  const showCapturedRequestsCard = savedKey !== null
    && savedKey.dump_retention_seconds !== null
    && draft.dumpRetention === savedKey.dump_retention_seconds;

  const agentSetupModels = useMemo(
    () => (savedKey ? reachableModels(models, savedKey.upstream_ids) : []),
    [models, savedKey],
  );

  const switcherItems = useMemo(() => {
    const source = sortApiKeysByName(storedKeys ?? (savedKey ? [savedKey] : []));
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

  const persist = async (returnAfterSave: boolean) => {
    if (saving || hasInvalidClientSettings) return;
    setSubmitted(true);
    if (!trimmedName || draft.dumpRetention === 'invalid') return;
    const retention = parsedRetention(draft.dumpRetention);
    setSaving(true);
    setError(null);
    try {
      const common = {
        name: trimmedName,
        enabled: draft.enabled,
        upstream_ids: draft.upstreamOverride ? draft.upstreamIds : null,
        dump_retention_seconds: retention,
        client_settings: toClientSettingsOverrides(draft.clientSettings),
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
      const refreshed = await syncApiKeysAfterMutation(store => store.upsertKeyLocal(result.data));
      if (refreshed.error !== null) {
        if (returnAfterSave) useApiKeysDataStore.getState().setError(refreshed.error);
        else setError(refreshed.error);
      }
      const nextKey = refreshed.keys?.find(item => item.id === result.data.id) ?? result.data;
      const wasCreate = savedKey === null;
      setSavedKey(nextKey);
      setDraft(draftFromKey(nextKey));
      setSubmitted(false);
      handle.succeed(t(`apiKeys.toast.${mutationKind}.success`, { name: nextKey.name }));
      if (returnAfterSave) {
        bypassBlockerRef.current = true;
        void navigate('/dashboard/services/api-keys', slideBackNavigation);
      } else if (wasCreate) {
        onCreatedKey?.(nextKey.id);
        bypassBlockerRef.current = true;
        void navigate(`/dashboard/services/api-keys/${encodeURIComponent(nextKey.id)}`, rewrite);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (): Promise<string | null> => {
    if (!savedKey) return null;
    const result = await deleteApiKeyAndSync(savedKey, toasts, {
      pending: t('apiKeys.toast.delete.pending', { name: savedKey.name }),
      success: t('apiKeys.toast.delete.success', { name: savedKey.name }),
    });
    if (!result.ok) return result.error;
    bypassBlockerRef.current = true;
    void navigate('/dashboard/services/api-keys', slideBackNavigation);
    return null;
  };

  return <div className="grid min-w-0">
    <PageHeader
      breadcrumbAriaLabel={t('apiKeys.breadcrumbLabel')}
      className={SETTINGS_COLUMN_MAX_WIDTH_CLASS}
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
                  onSelect={item => {
                    if (item.id !== savedKey.id) {
                      void navigate(`/dashboard/services/api-keys/${encodeURIComponent(item.id)}`, pageNavigation);
                    }
                  }}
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
        void persist(false);
      }}
    >
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={t('apiKeys.detail.sectionSettings')} />
      </div>

      <SettingsCard
        action={<SettingsSwitch
          checked={draft.enabled}
          disabled={saving}
          label={t('apiKeys.form.enabled')}
          onChange={enabled => patchDraft({ enabled })}
        />}
        description={t('apiKeys.form.enabledHint')}
        header={t('apiKeys.form.enabled')}
        icon={<KeyIcon enabled={draft.enabled} />}
      />

      <SettingsCard
        action={<Field
          validationMessage={nameError}
          validationState={nameError ? 'error' : 'none'}
        >
          <Input
            aria-label={t('apiKeys.form.name')}
            disabled={saving}
            onChange={(_, data) => patchDraft({ name: data.value })}
            placeholder={t('apiKeys.form.namePlaceholder')}
            value={draft.name}
          />
        </Field>}
        description={t('apiKeys.form.nameHint')}
        header={t('apiKeys.form.name')}
        icon={<TextEditStyle24Regular />}
      />

      <UpstreamAccessControl
        available={upstreams}
        disabled={saving}
        ids={draft.upstreamIds}
        override={draft.upstreamOverride}
        onChange={next => patchDraft({ upstreamOverride: next.override, upstreamIds: next.ids })}
      />

      <RetentionField
        description={t('apiKeys.form.retentionHint')}
        disabled={saving}
        icon={<History24Regular />}
        label={t('apiKeys.form.retention')}
        offLabel={t('apiKeys.retention.offCapture')}
        offValue={null}
        onChange={dumpRetention => patchDraft({ dumpRetention })}
        presets={DUMP_RETENTION_PRESETS}
        value={draft.dumpRetention}
      />
      {retentionWarning !== null && (
        <OutcomeMessageBar intent="warning">{retentionWarning}</OutcomeMessageBar>
      )}

      <ClientSettingsSectionHeader scope="key" />

      <ClientSettingsCards
        disabled={saving}
        modelsPreview={scopedModelsPreview}
        onChange={clientSettings => patchDraft({ clientSettings })}
        parent={parentClientSettings}
        savedEffectiveOpenAIResponsesRetentionSeconds={savedEffectiveOpenAIResponsesRetentionSeconds}
        scope="key"
        value={draft.clientSettings}
      />

      {error && (
        <div className="mt-2">
          <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-start gap-2 mt-3">
        <Button disabled={saving} onClick={() => void navigate('/dashboard/services/api-keys', slideBackNavigation)}>
          {t('ui.cancel')}
        </Button>
        {([
          { primary: false, labelKey: isCreate ? 'apiKeys.actions.create' : 'ui.save' },
          { primary: true, labelKey: isCreate ? 'apiKeys.actions.createAndReturn' : 'apiKeys.actions.saveAndReturn' },
        ] as const).map(button => (
          <Button
            appearance={button.primary ? 'primary' : 'secondary'}
            disabled={!isCreate && !hasUnsavedChanges}
            disabledFocusable={saving || hasInvalidClientSettings}
            key={button.labelKey}
            onClick={button.primary ? () => void persist(true) : undefined}
            type={button.primary ? 'button' : 'submit'}
          >
            {t(button.labelKey)}
          </Button>
        ))}
      </div>
    </form>

    {savedKey !== null && (
      <>
        <div className={`${SETTINGS_PAGE_CLASS} mt-8`}>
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
              to={`/dashboard/monitor/requests?key=${encodeURIComponent(savedKey.id)}`}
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

        <div className="mt-8 min-w-0">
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
              const refreshed = await syncApiKeysAfterMutation(store => store.upsertKeyLocal(rotated));
              if (refreshed.error !== null) setError(refreshed.error);
              setSavedKey(refreshed.keys?.find(item => item.id === rotated.id) ?? rotated);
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

const retentionWarningText = (
  previous: number | null,
  next: number | null | 'invalid',
  t: TFunction,
) => {
  if (previous === null || next === 'invalid') return null;
  if (next === null) return t('apiKeys.retention.warningDisable');
  if (next < previous) return t('apiKeys.retention.warningShrink');
  return null;
};

function RotateKeyDialog({
  apiKey,
  onOpenChange,
  open,
  onSaved,
}: {
  apiKey: ApiKey;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: (key: ApiKey) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const dangerText = useDangerTextClass();
  const toasts = useOutcomeToasts();
  const [keySource, setKeySource] = useState<KeySource>('generate');
  const [customKey, setCustomKey] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({
    onClose: close,
    values: { customKey, keySource },
  });
  const label = t('apiKeys.form.customKey');
  const trimmedKey = customKey.trim();
  const customKeyError = submitted && keySource === 'custom' && !trimmedKey
    ? t('apiKeys.validation.customKeyRequired')
    : undefined;

  const rotate = async () => {
    if (saving) return;
    setSubmitted(true);
    if (keySource === 'custom' && !trimmedKey) return;
    setSaving(true);
    setError(null);
    try {
      const handle = toasts.start(t('apiKeys.toast.rotate.pending', { name: apiKey.name }));
      const result = await callApi(() => api.api.keys[':id'].rotate.$post({
        param: { id: apiKey.id },
        json: keySource === 'custom'
          ? { key_source: 'custom', custom_key: trimmedKey }
          : { key_source: 'generate' },
      }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      onOpenChange(false);
      handle.succeed(t('apiKeys.toast.rotate.success', { name: apiKey.name }));
      await onSaved(result.data);
    } finally {
      setSaving(false);
    }
  };

  return <>
    {discardConfirmation}
    <DialogShell
      actions={<DialogActions>
        <Button disabled={saving} onClick={requestClose}>{t('ui.cancel')}</Button>
        <Button appearance="primary" disabledFocusable={saving} type="submit">{t('apiKeys.actions.rotate')}</Button>
      </DialogActions>}
      onOpenChange={(_, data) => { if (!data.open && !saving) requestClose(); }}
      onSubmit={() => void rotate()}
      open={open}
      title={<DialogTitle>{t('apiKeys.rotate.title')}</DialogTitle>}
    >
      <Text className="text-fui-fg2" size={200}>{t('apiKeys.rotate.message', { name: apiKey.name })}</Text>
      <div
        aria-describedby={customKeyError ? errorId : undefined}
        aria-label={label}
        className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 min-w-0 max-[620px]:grid-cols-1"
        role="group"
      >
        <ChoiceGroup
          ariaLabel={label}
          items={[
            { value: 'generate', label: t('apiKeys.source.generate'), disabled: saving },
            { value: 'custom', label: t('apiKeys.source.custom'), disabled: saving },
          ]}
          onChange={value => setKeySource(value as KeySource)}
          value={keySource}
        />
        <Input
          aria-invalid={Boolean(customKeyError)}
          aria-label={label}
          disabled={saving || keySource !== 'custom'}
          onChange={(_, data) => setCustomKey(data.value)}
          placeholder={t('apiKeys.form.customKeyPlaceholder')}
          value={customKey}
        />
        {customKeyError && (
          <Text className={`col-start-2 max-[620px]:col-start-1 ${dangerText}`} id={errorId} role="alert" size={200}>
            {customKeyError}
          </Text>
        )}
      </div>
      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    </DialogShell>
  </>;
}
