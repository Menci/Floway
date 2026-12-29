import { TextEditStyle24Regular } from '@fluentui/react-icons';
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
import { SingleSignOnSection } from '../components/single-sign-on/section';
import type { DirectoryGroupOption } from '../components/users/directory';
import { useTranslation } from '../i18n/translation';
import { useSiteSettingsStore } from '../stores/site-settings-store';
import type { Route } from './+types/dashboard-admin-site-settings';
import { requireDashboardAdmin } from './guards';
import { resolveClientSettings, type ClientSettingsOverrides } from '@floway-dev/gateway-contracts';
import { PageHeader, Input, SETTINGS_COLUMN_MAX_WIDTH_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_SECTION_HEADER_CLASS, OutcomeMessageBar, useOutcomeToasts, SectionHeader, SettingsCard } from '@floway-dev/web-ui';
import { Button, Field } from '@floway-dev/web-winui';

// The gateway's siteSettingsBody and the site_settings column both enforce this
// bound; a client that accepted more would only surface the server's rejection
// after a round trip.
const SITE_NAME_MAX_LENGTH = 64;

const DEFAULT_RESOLVED_CLIENT_SETTINGS = resolveClientSettings({});

interface LoaderData {
  siteName: string | null;
  error: string | null;
  globalClientSettings: ClientSettingsOverrides | null;
  clientSettingsError: string | null;
  singleSignOn: { settings: SingleSignOnSettings; groups: DirectoryGroupOption[] } | null;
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

const siteNameSchema = z.object({
  siteName: z
    .string()
    .max(SITE_NAME_MAX_LENGTH, 'settings.site.validation.tooLong'),
});

type SiteNameFormValues = z.infer<typeof siteNameSchema>;

export default function DashboardAdminSiteSettings({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const setSiteName = useSiteSettingsStore(state => state.setSiteName);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<SiteNameFormValues>({
    resolver: zodResolver(siteNameSchema),
    defaultValues: { siteName: loaderData.siteName ?? '' },
  });

  useEffect(() => {
    reset({ siteName: loaderData.siteName ?? '' });
  }, [loaderData.siteName, reset]);

  const submit = async (values: SiteNameFormValues) => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    const trimmed = values.siteName.trim();
    const result = await putSiteSettings({ site_name: trimmed === '' ? null : trimmed });
    setSaving(false);
    if (result.error) {
      setSaveError(result.error.message);
      return;
    }
    // The wordmark and title read the store, so the page and the rest of the
    // dashboard agree without another round trip. The field takes the stored
    // form too: the gateway trims and maps a blank to NULL, and leaving the
    // typed whitespace there would show a value the deployment does not hold.
    setSiteName(result.data.site_name);
    reset({ siteName: result.data.site_name ?? '' });
    toasts.succeed(t('settings.site.updated'));
  };

  return (
    <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
      <PageHeader className={SETTINGS_COLUMN_MAX_WIDTH_CLASS} title={t('settings.site.title')} />

      <div className={SETTINGS_PAGE_CLASS}>
        <div className={SETTINGS_SECTION_HEADER_CLASS}><SectionHeader level={4} title={t('settings.site.general')} /></div>
        {/* A failed read is not an empty setting: offering the form would let a
            save overwrite a name this page never saw. */}
        {loaderData.error
          ? <OutcomeMessageBar>{loaderData.error}</OutcomeMessageBar>
          : <form className="grid gap-1" onSubmit={event => void handleSubmit(submit)(event)}>
              <SettingsCard
                action={<div className="w-[240px] max-w-full">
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
