import { Storage24Regular, TextEditStyle24Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';

import { api, callApi } from '../api/client';
import { getClientSettings, putGlobalClientSettings } from '../api/client-settings';
import { getSingleSignOn, type SingleSignOnSettings } from '../api/single-sign-on';
import { getSiteSettings, putSiteSettings } from '../api/site-settings';
import { codexPreviewFromModelsResult, type CodexModelsPreview } from '../components/client-settings/codex-auto-approval-card';
import { ClientSettingsSection } from '../components/client-settings/section';
import { ClientSettingsSectionHeader } from '../components/client-settings/section-header';
import type { GroupOption } from '../components/groups/field';
import { SingleSignOnSection } from '../components/single-sign-on/section';
import { useTranslation } from '../i18n/translation';
import { useBootstrapStore } from '../stores/bootstrap-store';
import type { Route } from './+types/dashboard-admin-site-settings';
import { requireDashboardAdmin } from './guards';
import { resolveClientSettings, type ClientSettingsOverrides } from '@floway-dev/gateway-contracts';
import { Dropdown, Input, LISTBOX_POSITIONING, OutcomeMessageBar, PageHeader, SectionHeader, SETTINGS_COLUMN_MAX_WIDTH_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_SECTION_HEADER_CLASS, SettingsCard, useOutcomeToasts } from '@floway-dev/web-ui';
import { Button, Field, Option } from '@floway-dev/web-winui';

// The gateway's siteSettingsBody.site_name and the site_settings.site_name
// column both enforce this bound; a client that accepted more would only
// surface the server's rejection after a round trip.
const SITE_NAME_MAX_LENGTH = 64;

const DEFAULT_RESOLVED_CLIENT_SETTINGS = resolveClientSettings({});
const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;

type OffloadChoice = 'default' | 'on' | 'off';

const offloadChoiceFor = (value: boolean | null): OffloadChoice =>
  value === null ? 'default' : value ? 'on' : 'off';

const offloadSettingFor = (choice: string): boolean | null => {
  switch (choice) {
  case 'default':
    return null;
  case 'on':
    return true;
  case 'off':
    return false;
  default:
    throw new RangeError(`Unexpected offload choice: ${choice}`);
  }
};

interface LoaderData {
  siteName: string | null;
  offloadLargeRequestFields: boolean | null;
  offloadLargeRequestFieldsDefault: boolean;
  error: string | null;
  globalClientSettings: ClientSettingsOverrides | null;
  clientSettingsError: string | null;
  singleSignOn: { settings: SingleSignOnSettings; groups: GroupOption[] } | null;
  singleSignOnError: string | null;
  codexPreview?: CodexModelsPreview | undefined;
}

export async function clientLoader(): Promise<LoaderData> {
  await requireDashboardAdmin();
  const [siteResult, clientSettingsResult, singleSignOnResult, groupsResult, modelsResult] = await Promise.all([
    getSiteSettings(),
    getClientSettings(),
    getSingleSignOn(),
    callApi(() => api.api.groups.$get()),
    callApi(() => api.api.models.$get({ query: {} })),
  ]);
  return {
    siteName: siteResult.error ? null : siteResult.data.site_name,
    offloadLargeRequestFields: siteResult.error ? null : siteResult.data.offload_large_request_fields,
    offloadLargeRequestFieldsDefault: siteResult.error ? false : siteResult.data.offload_large_request_fields_default,
    error: siteResult.error ? siteResult.error.message : null,
    globalClientSettings: clientSettingsResult.error ? null : clientSettingsResult.data.global,
    clientSettingsError: clientSettingsResult.error ? clientSettingsResult.error.message : null,
    singleSignOn: singleSignOnResult.error || groupsResult.error ? null : {
      settings: singleSignOnResult.data,
      groups: groupsResult.data.map(group => ({
        id: group.id,
        name: group.name,
        hue: group.hue,
        memberCount: group.memberIds.length,
      })),
    },
    singleSignOnError: singleSignOnResult.error?.message ?? groupsResult.error?.message ?? null,
    codexPreview: codexPreviewFromModelsResult(modelsResult),
  };
}

const siteSettingsFormSchema = z.object({
  siteName: z
    .string()
    .max(SITE_NAME_MAX_LENGTH, 'settings.site.validation.tooLong'),
  offloadLargeRequestFields: z.boolean().nullable(),
});

type SiteSettingsFormValues = z.infer<typeof siteSettingsFormSchema>;

export default function DashboardAdminSiteSettings({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const setSiteName = useBootstrapStore(state => state.setSiteName);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const defaultOffload = loaderData.offloadLargeRequestFieldsDefault;
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<SiteSettingsFormValues>({
    resolver: zodResolver(siteSettingsFormSchema),
    defaultValues: {
      siteName: loaderData.siteName ?? '',
      offloadLargeRequestFields: loaderData.offloadLargeRequestFields,
    },
  });

  useEffect(() => {
    reset({
      siteName: loaderData.siteName ?? '',
      offloadLargeRequestFields: loaderData.offloadLargeRequestFields,
    });
  }, [loaderData.siteName, loaderData.offloadLargeRequestFields, reset]);

  const offloadLabels: Record<OffloadChoice, string> = {
    default: t('settings.site.defaultValue', { value: t(defaultOffload ? 'ui.on' : 'ui.off') }),
    on: t('ui.on'),
    off: t('ui.off'),
  };

  const submit = async (values: SiteSettingsFormValues) => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    const trimmed = values.siteName.trim();
    const result = await putSiteSettings({
      site_name: trimmed === '' ? null : trimmed,
      offload_large_request_fields: values.offloadLargeRequestFields,
    });
    setSaving(false);
    if (result.error) {
      setSaveError(result.error.message);
      return;
    }
    // The wordmark and title read the store, so the page and the rest of the
    // dashboard agree without another round trip. Resetting adopts the stored
    // values too: the gateway trims `site_name` and maps a blank to NULL, and
    // leaving typed whitespace in that field would show a value the deployment
    // does not hold.
    setSiteName(result.data.site_name);
    reset({
      siteName: result.data.site_name ?? '',
      offloadLargeRequestFields: result.data.offload_large_request_fields,
    });
    toasts.succeed(t('settings.site.updated'));
  };

  return (
    <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
      <PageHeader className={SETTINGS_COLUMN_MAX_WIDTH_CLASS} title={t('settings.site.title')} />

      <div className={SETTINGS_PAGE_CLASS}>
        <div className={SETTINGS_SECTION_HEADER_CLASS}><SectionHeader level={4} title={t('settings.site.general')} /></div>
        {/* A failed read is not an empty setting: offering the form would let a
            save overwrite a value this page never saw. */}
        {loaderData.error
          ? <OutcomeMessageBar>{loaderData.error}</OutcomeMessageBar>
          : <form className="grid gap-1" onSubmit={event => void handleSubmit(submit)(event)}>
              <SettingsCard
                action={<div className="w-[var(--floway-select-min-width,var(--winui-combo-box-min-width))] max-w-full">
                  <Controller
                    control={control}
                    name="siteName"
                    render={({ field }) => (
                      <Field
                        validationMessage={errors.siteName?.message ? t(errors.siteName.message, { max: SITE_NAME_MAX_LENGTH }) : undefined}
                        validationState={errors.siteName ? 'error' : 'none'}
                      >
                        <Input
                          {...field}
                          aria-label={t('settings.site.name')}
                          disabled={saving}
                          maxLength={SITE_NAME_MAX_LENGTH}
                          placeholder={t('settings.site.namePlaceholder')}
                        />
                      </Field>
                    )}
                  />
                </div>}
                description={t('settings.site.nameHint')}
                header={t('settings.site.name')}
                icon={<TextEditStyle24Regular />}
              />

              <SettingsCard
                action={<Controller
                  control={control}
                  name="offloadLargeRequestFields"
                  render={({ field }) => {
                    const choice = offloadChoiceFor(field.value);
                    return (
                      <Dropdown
                        aria-label={t('settings.site.offloadLargeRequestFields.title')}
                        disabled={saving}
                        listWidth="content"
                        onOptionSelect={(_, data) => {
                          if (data.optionValue === undefined) return;
                          field.onChange(offloadSettingFor(data.optionValue));
                        }}
                        positioning={DROPDOWN_POSITIONING}
                        selectedOptions={[choice]}
                        value={offloadLabels[choice]}
                      >
                        <Option text={offloadLabels.default} value="default">{offloadLabels.default}</Option>
                        <Option text={offloadLabels.on} value="on">{offloadLabels.on}</Option>
                        <Option text={offloadLabels.off} value="off">{offloadLabels.off}</Option>
                      </Dropdown>
                    );
                  }}
                />}
                description={t('settings.site.offloadLargeRequestFields.description')}
                header={t('settings.site.offloadLargeRequestFields.title')}
                icon={<Storage24Regular />}
              />

              {saveError && <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>}

              <div className="flex justify-start mt-3">
                <Button appearance="primary" disabledFocusable={saving} type="submit">
                  {t('settings.site.save')}
                </Button>
              </div>
            </form>}

        <div className={SETTINGS_SECTION_HEADER_CLASS}><SectionHeader level={4} title={t('settings.singleSignOn.section')} /></div>
        {loaderData.singleSignOn === null
          ? <OutcomeMessageBar>{loaderData.singleSignOnError}</OutcomeMessageBar>
          : <SingleSignOnSection groups={loaderData.singleSignOn.groups} initialSettings={loaderData.singleSignOn.settings} />}

        <ClientSettingsSectionHeader scope="global" />
        {loaderData.clientSettingsError
          ? <OutcomeMessageBar>{loaderData.clientSettingsError}</OutcomeMessageBar>
          : loaderData.globalClientSettings !== null && (
            <ClientSettingsSection
              codexPreview={loaderData.codexPreview}
              initialSettings={loaderData.globalClientSettings}
              onSave={async next => {
                const res = await putGlobalClientSettings(next);
                return res.error ? res : { data: res.data.global };
              }}
              parent={DEFAULT_RESOLVED_CLIENT_SETTINGS}
              scope="global"
            />
          )}
      </div>
    </section>
  );
}
